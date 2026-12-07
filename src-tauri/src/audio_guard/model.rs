//! The Audio guard's plain logic (no Windows calls, all unit-tested):
//! settings, who changed what, what to do about it, snapshots and their
//! differences, the change log, preferred-device fallback, and auto-duck.

use serde::{Deserialize, Serialize};

/// 0 = playback (render), 1 = recording (capture).
pub type Flow = u8;
/// 0 = console, 1 = multimedia, 2 = communications.
pub type Role = u8;

pub fn flow_name(f: Flow) -> &'static str {
    if f == 0 {
        "playback"
    } else {
        "recording"
    }
}

pub fn role_name(r: Role) -> &'static str {
    match r {
        0 => "default",
        1 => "default (multimedia)",
        _ => "communications",
    }
}

/// A device as the user picked it: the id, plus the name to find it again
/// if Windows gives it a new id (some drivers do after an update).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DevicePick {
    pub id: String,
    #[serde(default)]
    pub name: String,
}

/// What to do when something other than Lastshot changes a protected setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Policy {
    /// A notification with "Restore mine" / "Keep new".
    #[default]
    Ask,
    /// Put it back at once.
    Restore,
    /// Keep Windows' change; only log it.
    Accept,
}

/// The preferred default device for one flow and role group, in order:
/// the first one that is connected wins ("Arctis, else Speakers").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PreferredDefault {
    pub flow: Flow,
    /// false: console + multimedia; true: communications.
    pub comm: bool,
    pub order: Vec<DevicePick>,
}

impl PreferredDefault {
    pub fn roles(&self) -> &'static [Role] {
        if self.comm {
            &[2]
        } else {
            &[0, 1]
        }
    }
}

/// Everything Lastshot keeps for one app, keyed by exe name (so an update
/// that moves the app's folder keeps it). The app's output lives in the
/// existing "Send to" rules (`Settings::app_outputs`); this holds the rest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppPref {
    pub exe: String,
    #[serde(default)]
    pub input: Option<DevicePick>,
    /// 0..1, None = leave it.
    #[serde(default)]
    pub volume: Option<f32>,
    #[serde(default)]
    pub mute: Option<bool>,
    /// Overrides the global policy for this app.
    #[serde(default)]
    pub policy: Option<Policy>,
    /// Never lowered by auto-duck (e.g. the voice chat app).
    #[serde(default)]
    pub no_duck: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRule {
    pub device_id: String,
    pub policy: Policy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuckSettings {
    pub enabled: bool,
    /// Mic level that counts as talking, dBFS.
    pub threshold_db: f32,
    /// How much to lower the other apps, dB (3-30).
    pub amount_db: f32,
    /// How long after the mic goes quiet the apps come back, ms.
    pub release_ms: u32,
}

impl Default for DuckSettings {
    fn default() -> Self {
        Self { enabled: false, threshold_db: -40.0, amount_db: 12.0, release_ms: 800 }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardSettings {
    /// The guard watches and acts. Off by default: nothing is touched
    /// until the user turns it on.
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub policy: Policy,
    /// "Always restore mine": also show a small notification.
    #[serde(default)]
    pub notify_restores: bool,
    /// Mute an app while it plays on the wrong device.
    #[serde(default)]
    pub strict: bool,
    #[serde(default)]
    pub defaults: Vec<PreferredDefault>,
    #[serde(default)]
    pub apps: Vec<AppPref>,
    #[serde(default)]
    pub device_rules: Vec<DeviceRule>,
    #[serde(default)]
    pub duck: DuckSettings,
    /// Global shortcut that mutes the default microphone, e.g. "Ctrl+Alt+M".
    #[serde(default)]
    pub mic_mute_hotkey: String,
    /// Keys for everyday sound (see `keys.rs`); empty = no key.
    #[serde(default)]
    pub vol_up_hotkey: String,
    #[serde(default)]
    pub vol_down_hotkey: String,
    #[serde(default)]
    pub vol_mute_hotkey: String,
    #[serde(default)]
    pub out_next_hotkey: String,
    #[serde(default)]
    pub in_next_hotkey: String,
    /// The app the volume keys change ("" = the app in front).
    #[serde(default)]
    pub vol_target: String,
    /// Percent per press, 1-25.
    #[serde(default = "default_vol_step")]
    pub vol_step: u32,
    /// A quick switch of the output also sets the communications device.
    #[serde(default)]
    pub switch_comms: bool,
}

fn default_vol_step() -> u32 {
    5
}

impl Default for GuardSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            policy: Policy::Ask,
            notify_restores: false,
            strict: false,
            defaults: Vec::new(),
            apps: Vec::new(),
            device_rules: Vec::new(),
            duck: DuckSettings::default(),
            mic_mute_hotkey: String::new(),
            vol_up_hotkey: String::new(),
            vol_down_hotkey: String::new(),
            vol_mute_hotkey: String::new(),
            out_next_hotkey: String::new(),
            in_next_hotkey: String::new(),
            vol_target: String::new(),
            vol_step: 5,
            switch_comms: false,
        }
    }
}

impl GuardSettings {
    pub fn app(&self, exe: &str) -> Option<&AppPref> {
        self.apps.iter().find(|a| a.exe.eq_ignore_ascii_case(exe))
    }

    pub fn app_mut(&mut self, exe: &str) -> &mut AppPref {
        if let Some(i) = self.apps.iter().position(|a| a.exe.eq_ignore_ascii_case(exe)) {
            return &mut self.apps[i];
        }
        self.apps.push(AppPref { exe: exe.to_string(), ..Default::default() });
        self.apps.sort_by_key(|a| a.exe.to_lowercase());
        let i = self.apps.iter().position(|a| a.exe.eq_ignore_ascii_case(exe)).unwrap_or(0);
        &mut self.apps[i]
    }

    /// Drops app entries that no longer hold anything.
    pub fn tidy(&mut self) {
        self.apps.retain(|a| a.input.is_some() || a.volume.is_some() || a.mute.is_some() || a.policy.is_some() || a.no_duck);
        self.defaults.retain(|d| !d.order.is_empty());
    }

    pub fn preferred(&self, flow: Flow, role: Role) -> Option<&PreferredDefault> {
        self.defaults.iter().find(|d| d.flow == flow && d.roles().contains(&role))
    }

    /// Puts `pick` first in the preferred list of `flow` for these roles (the
    /// calls role when it is `[2]`). Nothing is added when no list exists for
    /// them: the guard has no preference there, so there is nothing to fight.
    pub fn prefer_first(&mut self, flow: Flow, roles: &[Role], pick: &DevicePick) {
        let comm = roles == [2];
        if let Some(d) = self.defaults.iter_mut().find(|d| d.flow == flow && d.comm == comm) {
            d.order.retain(|x| x.id != pick.id);
            d.order.insert(0, pick.clone());
        }
    }

    /// The policy for a change to `device_id` or to `exe`'s routing.
    pub fn policy_for(&self, exe: Option<&str>, device_id: Option<&str>) -> Policy {
        if let Some(p) = exe.and_then(|e| self.app(e)).and_then(|a| a.policy) {
            return p;
        }
        if let Some(r) = device_id.and_then(|d| self.device_rules.iter().find(|r| r.device_id == d)) {
            return r.policy;
        }
        self.policy
    }
}

/// The first preferred device that is connected now. Matches by id, then by
/// name (a driver update can give a device a new id).
pub fn pick_connected<'a>(order: &'a [DevicePick], active: &[(String, String)]) -> Option<(&'a DevicePick, String)> {
    for p in order {
        if active.iter().any(|(id, _)| *id == p.id) {
            return Some((p, p.id.clone()));
        }
        if !p.name.is_empty() {
            if let Some((id, _)) = active.iter().find(|(_, n)| n.eq_ignore_ascii_case(&p.name)) {
                return Some((p, id.clone()));
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Who changed it, and what to do
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Cause {
    /// Windows, right after a device came, went or changed state.
    Windows,
    /// Someone changed it in Windows' settings or another app.
    User,
    /// Lastshot's own change from the Audio tab.
    Lastshot,
    /// Lastshot's guard putting the user's choice back.
    Guard,
    /// Restoring a snapshot.
    Restore,
}

/// A change this soon after a device event is Windows' doing.
pub const DEVICE_EVENT_WINDOW_MS: u64 = 3000;
/// A change this soon after Lastshot wrote the same setting is our own echo.
pub const OWN_WRITE_WINDOW_MS: u64 = 2000;

/// `since_device_event` / `since_own_write`: ms since the last device
/// event / since Lastshot last set this same setting (None = never).
pub fn classify(since_device_event: Option<u64>, since_own_write: Option<u64>) -> Cause {
    if since_own_write.is_some_and(|ms| ms <= OWN_WRITE_WINDOW_MS) {
        return Cause::Guard;
    }
    if since_device_event.is_some_and(|ms| ms <= DEVICE_EVENT_WINDOW_MS) {
        return Cause::Windows;
    }
    Cause::User
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    /// Our own change echoing back: nothing to do.
    Ignore,
    Restore,
    Ask,
    Accept,
}

/// What the guard does about a change. A Lastshot cable never stays a
/// default by Windows' doing: Windows makes every new USB audio device the
/// default, so that switch is always undone.
pub fn decide(cause: Cause, policy: Policy, new_is_cable: bool, user_picked_new: bool) -> Decision {
    match cause {
        Cause::Guard | Cause::Lastshot | Cause::Restore => Decision::Ignore,
        _ if new_is_cable && !user_picked_new && cause == Cause::Windows => Decision::Restore,
        _ => match policy {
            Policy::Ask => Decision::Ask,
            Policy::Restore => Decision::Restore,
            Policy::Accept => Decision::Accept,
        },
    }
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapDefault {
    pub flow: Flow,
    pub role: Role,
    pub id: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SnapApp {
    pub exe: String,
    #[serde(default)]
    pub output: Option<DevicePick>,
    #[serde(default)]
    pub input: Option<DevicePick>,
    #[serde(default)]
    pub volume: Option<f32>,
    #[serde(default)]
    pub mute: Option<bool>,
    /// The output is a Lastshot "Send to" rule (not just where it plays now).
    #[serde(default)]
    pub ruled: bool,
}

/// The whole audio setup at one moment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: String,
    /// Named snapshots are the user's scenes ("Gaming"); None = automatic.
    #[serde(default)]
    pub name: Option<String>,
    /// ms since 1970.
    pub time: u64,
    /// Why an automatic one was taken.
    #[serde(default)]
    pub reason: String,
    pub defaults: Vec<SnapDefault>,
    pub apps: Vec<SnapApp>,
    #[serde(default)]
    pub cables: Option<serde_json::Value>,
    #[serde(default)]
    pub guard: Option<GuardSettings>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub what: String,
    pub from: String,
    pub to: String,
}

fn pick_label(p: &Option<DevicePick>) -> String {
    match p {
        Some(d) if !d.name.is_empty() => d.name.clone(),
        Some(d) => d.id.clone(),
        None => "Windows' default".into(),
    }
}

fn vol_label(v: Option<f32>) -> String {
    v.map(|x| format!("{:.0}%", x * 100.0)).unwrap_or_else(|| "as is".into())
}

/// What restoring `to` would change, starting from `from`.
pub fn diff(from: &Snapshot, to: &Snapshot) -> Vec<Change> {
    let mut out = Vec::new();
    for d in &to.defaults {
        let cur = from.defaults.iter().find(|c| c.flow == d.flow && c.role == d.role);
        if cur.map(|c| c.id != d.id).unwrap_or(true) {
            out.push(Change {
                what: format!("Default {} device ({})", flow_name(d.flow), role_name(d.role)),
                from: cur.map(|c| if c.name.is_empty() { c.id.clone() } else { c.name.clone() }).unwrap_or_else(|| "none".into()),
                to: if d.name.is_empty() { d.id.clone() } else { d.name.clone() },
            });
        }
    }
    for a in &to.apps {
        let empty = SnapApp::default();
        let cur = from.apps.iter().find(|c| c.exe.eq_ignore_ascii_case(&a.exe)).unwrap_or(&empty);
        let app = a.exe.trim_end_matches(".exe");
        if cur.output.as_ref().map(|d| &d.id) != a.output.as_ref().map(|d| &d.id) {
            out.push(Change { what: format!("{app} plays on"), from: pick_label(&cur.output), to: pick_label(&a.output) });
        }
        if cur.input.as_ref().map(|d| &d.id) != a.input.as_ref().map(|d| &d.id) {
            out.push(Change { what: format!("{app} records from"), from: pick_label(&cur.input), to: pick_label(&a.input) });
        }
        if a.volume.is_some() && cur.volume.map(|v| (v * 100.0).round()) != a.volume.map(|v| (v * 100.0).round()) {
            out.push(Change { what: format!("{app} volume"), from: vol_label(cur.volume), to: vol_label(a.volume) });
        }
        if a.mute.is_some() && cur.mute != a.mute {
            let l = |m: Option<bool>| match m {
                Some(true) => "muted".to_string(),
                Some(false) => "not muted".to_string(),
                None => "as is".to_string(),
            };
            out.push(Change { what: format!("{app} mute"), from: l(cur.mute), to: l(a.mute) });
        }
    }
    if to.cables.is_some() && from.cables != to.cables {
        out.push(Change { what: "Cables setup".into(), from: "current".into(), to: "from the snapshot".into() });
    }
    if to.guard.is_some() && from.guard != to.guard {
        out.push(Change { what: "Guard settings".into(), from: "current".into(), to: "from the snapshot".into() });
    }
    out
}

/// Which automatic snapshots to delete: keep the newest `keep` and none
/// older than `max_age_ms`. Named ones are never pruned. Returns ids.
pub fn prune(snaps: &[(String, u64, bool)], now: u64, keep: usize, max_age_ms: u64) -> Vec<String> {
    let mut auto: Vec<&(String, u64, bool)> = snaps.iter().filter(|s| !s.2).collect();
    auto.sort_by_key(|s| std::cmp::Reverse(s.1));
    auto.iter()
        .enumerate()
        .filter(|(i, s)| *i >= keep || now.saturating_sub(s.1) > max_age_ms)
        .map(|(_, s)| s.0.clone())
        .collect()
}

pub const AUTO_KEEP: usize = 100;
pub const AUTO_MAX_AGE_MS: u64 = 30 * 24 * 3600 * 1000;

/// Snapshot names and ids become file names: keep them plain.
pub fn clean_snapshot_name(name: &str) -> Result<String, String> {
    let n: String = name.trim().chars().filter(|c| !c.is_control()).collect();
    if n.is_empty() {
        return Err("Give it a name".into());
    }
    if n.chars().count() > 40 {
        return Err("Keep the name to 40 characters".into());
    }
    Ok(n)
}

pub fn valid_snapshot_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub time: u64,
    /// "default", "app-output", "app-input", "app-volume", "snapshot", "guard".
    pub kind: String,
    pub what: String,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    pub who: Cause,
    /// What the guard did: "restored", "asked", "kept", "muted", "logged", ...
    pub action: String,
}

pub const LOG_MAX_BYTES: u64 = 1024 * 1024;

/// Last `n` entries of a JSON-lines log (bad lines skipped), newest first.
pub fn parse_log(text: &str, n: usize) -> Vec<LogEntry> {
    let mut v: Vec<LogEntry> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    v.reverse();
    v.truncate(n);
    v
}

// ---------------------------------------------------------------------------
// Auto-duck
// ---------------------------------------------------------------------------

/// Lowers the other apps while the mic is in use: opens at the threshold,
/// closes when the level has stayed 6 dB below it for `release_ms`
/// (hysteresis, so speech pauses don't pump), with short gain ramps.
#[derive(Debug, Clone)]
pub struct Ducker {
    pub active: bool,
    quiet_ms: u32,
    /// Current gain applied to ducked apps, 0..1.
    pub gain: f32,
}

impl Default for Ducker {
    fn default() -> Self {
        Self { active: false, quiet_ms: 0, gain: 1.0 }
    }
}

pub const DUCK_HYSTERESIS_DB: f32 = 6.0;

impl Ducker {
    /// One step of `dt_ms` with the mic peak level `peak` (0..1).
    /// Returns the gain for ducked apps.
    pub fn step(&mut self, s: &DuckSettings, peak: f32, dt_ms: u32) -> f32 {
        let db = if peak > 0.0 { 20.0 * peak.log10() } else { -120.0 };
        if db >= s.threshold_db {
            self.active = true;
            self.quiet_ms = 0;
        } else if self.active {
            if db < s.threshold_db - DUCK_HYSTERESIS_DB {
                self.quiet_ms += dt_ms;
            } else {
                self.quiet_ms = 0;
            }
            if self.quiet_ms >= s.release_ms {
                self.active = false;
                self.quiet_ms = 0;
            }
        }
        let amount = s.amount_db.clamp(3.0, 30.0);
        let target = if self.active { 10f32.powf(-amount / 20.0) } else { 1.0 };
        // ~50 ms down, ~300 ms up.
        let rate = if target < self.gain { dt_ms as f32 / 50.0 } else { dt_ms as f32 / 300.0 };
        self.gain += (target - self.gain) * rate.min(1.0);
        if (self.gain - target).abs() < 0.002 {
            self.gain = target;
        }
        self.gain
    }
}

// ---------------------------------------------------------------------------
// Automatic changes: every one is shown and can be undone
// ---------------------------------------------------------------------------

/// How to put one automatic change back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Undo {
    /// Make `id` the default again for `roles` of `flow`; Lastshot had set `set`.
    Default { flow: Flow, roles: Vec<Role>, id: String, name: String, set: String },
    /// Put the app's processes' output (`render`) or mic back on `id` (None =
    /// Windows default); Lastshot had set `set`. One entry covers every copy
    /// of the app the same change moved.
    AppDevice { exe: String, pids: Vec<u32>, render: bool, id: Option<String>, name: String, set: Option<String> },
    /// Unmute an app strict mode muted.
    Unmute { exe: String, pid: u32 },
    /// Give one process back the volume / mute it had; Lastshot had set
    /// `set_volume` / `set_mute`.
    Volume { exe: String, pid: u32, volume: Option<f32>, mute: Option<bool>, set_volume: Option<f32>, set_mute: Option<bool> },
}

/// What is there now, for checking an Undo before it acts.
pub struct Live<'a> {
    pub default_of: &'a dyn Fn(Flow, Role) -> Option<String>,
    pub app_device: &'a dyn Fn(u32, bool) -> Option<Option<String>>,
    /// (volume, mute) of a process, None when it plays nothing.
    pub volume: &'a dyn Fn(u32) -> Option<(f32, bool)>,
    pub strict_muted: &'a dyn Fn(u32) -> bool,
}

/// An Undo acts only on what is still Lastshot's change: if the user (or
/// Windows) changed it since, it would overwrite their newer choice, so it
/// says so and does nothing. For an app, the processes still as Lastshot set
/// them (the others are left alone).
pub fn undo_check(u: &Undo, live: &Live) -> Result<Vec<u32>, String> {
    let changed = "It was changed again since, so Lastshot left it as it is now.";
    match u {
        Undo::Default { flow, roles, set, .. } => {
            if roles.iter().all(|r| (live.default_of)(*flow, *r).as_deref() == Some(set.as_str())) {
                Ok(Vec::new())
            } else {
                Err(changed.into())
            }
        }
        Undo::AppDevice { pids, render, set, .. } => {
            let mut alive = false;
            let ours: Vec<u32> = pids
                .iter()
                .copied()
                .filter(|p| match (live.app_device)(*p, *render) {
                    Some(now) => {
                        alive = true;
                        now == *set
                    }
                    None => false,
                })
                .collect();
            match (ours.is_empty(), alive) {
                (false, _) => Ok(ours),
                (true, true) => Err(changed.into()),
                (true, false) => Err("That app is not running any more.".into()),
            }
        }
        Undo::Unmute { pid, .. } => {
            if (live.strict_muted)(*pid) {
                Ok(vec![*pid])
            } else {
                Err("It is not muted by Lastshot any more.".into())
            }
        }
        Undo::Volume { pid, set_volume, set_mute, .. } => match (live.volume)(*pid) {
            None => Err("That app is not playing any more.".into()),
            Some((v, m)) => {
                let same_v = set_volume.is_none_or(|s| (s - v).abs() <= DUCK_TOUCH);
                let same_m = set_mute.is_none_or(|s| s == m);
                if same_v && same_m {
                    Ok(vec![*pid])
                } else {
                    Err(changed.into())
                }
            }
        },
    }
}

/// One thing the guard or a remembered rule changed by itself.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoChange {
    pub id: u64,
    /// ms since 1970.
    pub time: u64,
    pub text: String,
    pub undo: Option<Undo>,
    pub undone: bool,
    /// A remembered rule the user set (an app's volume or output at its
    /// start): listed, but no notification of its own.
    pub quiet: bool,
}

/// Automatic changes kept for the page (this run).
pub const AUTO_KEEP_CHANGES: usize = 40;

/// Adds a change, newest first, keeping at most `AUTO_KEEP_CHANGES`.
pub fn push_change(list: &mut Vec<AutoChange>, c: AutoChange) {
    list.insert(0, c);
    list.truncate(AUTO_KEEP_CHANGES);
}

// ---------------------------------------------------------------------------
// Auto-duck bookkeeping: never fight a slider the user moves
// ---------------------------------------------------------------------------

/// What one duck step does.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DuckPlan {
    /// pid → volume to write.
    pub writes: Vec<(u32, f32)>,
    /// Apps whose volume someone moved while ducked: left as they are from
    /// now on (and not "restored" over the new value).
    pub touched: Vec<(u32, String)>,
}

/// A volume differs from the one Lastshot last wrote by more than this:
/// someone else (the user, the app) set it.
pub const DUCK_TOUCH: f32 = 0.02;

/// One duck step: `live` = (pid, exe, volume now) of each app to duck,
/// `orig` = the volume each had before ducking, `last` = what Lastshot last
/// wrote. Apps changed by hand leave the duck (removed from `orig` and
/// `last`, listed in `touched`); the others get `orig * gain`.
pub fn duck_plan(
    live: &[(u32, String, f32)],
    orig: &mut std::collections::HashMap<u32, (String, f32)>,
    last: &mut std::collections::HashMap<u32, f32>,
    gain: f32,
) -> DuckPlan {
    let mut plan = DuckPlan::default();
    for (pid, exe, now) in live {
        let Some((_, o)) = orig.get(pid).cloned() else { continue };
        if let Some(l) = last.get(pid) {
            if (now - l).abs() > DUCK_TOUCH {
                orig.remove(pid);
                last.remove(pid);
                if !plan.touched.iter().any(|t| t.0 == *pid) {
                    plan.touched.push((*pid, exe.clone()));
                }
                continue;
            }
        }
        let v = (o * gain).clamp(0.0, 1.0);
        if !plan.writes.iter().any(|w| w.0 == *pid) {
            plan.writes.push((*pid, v));
            last.insert(*pid, v);
        }
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duck_leaves_a_slider_the_user_moved_alone() {
        use std::collections::HashMap;
        let mut orig: HashMap<u32, (String, f32)> = HashMap::new();
        let mut last: HashMap<u32, f32> = HashMap::new();
        orig.insert(1, ("game.exe".into(), 0.8));
        orig.insert(2, ("music.exe".into(), 0.5));
        // First step: both lowered from their own volume.
        let p = duck_plan(&[(1, "game.exe".into(), 0.8), (2, "music.exe".into(), 0.5)], &mut orig, &mut last, 0.25);
        assert_eq!(p.writes, vec![(1, 0.2), (2, 0.125)]);
        // The user drags the music up to 0.6 while ducked.
        let p = duck_plan(&[(1, "game.exe".into(), 0.2), (2, "music.exe".into(), 0.6)], &mut orig, &mut last, 0.3);
        assert_eq!(p.touched, vec![(2, "music.exe".to_string())]);
        assert_eq!(p.writes.len(), 1, "the music is not written again");
        assert!((p.writes[0].1 - 0.24).abs() < 1e-6);
        // At the release only the game gets its volume back: the music keeps the user's 0.6.
        assert!(orig.contains_key(&1) && !orig.contains_key(&2));
        // A new duck cycle may lower it again, from the user's new value (it is "fresh" then).
    }

    #[test]
    fn automatic_changes_are_kept_newest_first() {
        let mut v = Vec::new();
        for i in 0..(AUTO_KEEP_CHANGES as u64 + 5) {
            push_change(&mut v, AutoChange { id: i, time: i, text: format!("{i}"), undo: None, undone: false, quiet: false });
        }
        assert_eq!(v.len(), AUTO_KEEP_CHANGES);
        assert_eq!(v[0].id, AUTO_KEEP_CHANGES as u64 + 4);
        let u = Undo::AppDevice { exe: "Discord.exe".into(), pids: vec![7], render: true, id: None, name: "Windows default".into(), set: Some("aux".into()) };
        let j = serde_json::to_string(&u).unwrap();
        assert!(j.contains("\"kind\":\"appDevice\""), "{j}");
    }

    #[test]
    fn undo_never_overwrites_a_newer_change() {
        let tv = || Some("tv".to_string());
        let arctis = || Some("arctis".to_string());
        // Lastshot put the output back on the Arctis; Undo would make the TV the default again.
        let u = Undo::Default { flow: 0, roles: vec![0, 1], id: "tv".into(), name: "TV".into(), set: "arctis".into() };
        let dev = |_: u32, _: bool| None;
        let vol = |_: u32| None;
        let no = |_: u32| false;
        let still = |_: Flow, _: Role| arctis();
        assert!(undo_check(&u, &Live { default_of: &still, app_device: &dev, volume: &vol, strict_muted: &no }).is_ok());
        // The user picked the TV themselves meanwhile (or anything else): a late Undo does nothing.
        let moved = |_: Flow, r: Role| if r == 0 { tv() } else { arctis() };
        let e = undo_check(&u, &Live { default_of: &moved, app_device: &dev, volume: &vol, strict_muted: &no }).unwrap_err();
        assert!(e.contains("changed again"), "{e}");
        // An app: only the copies still where Lastshot put them are moved back.
        let a = Undo::AppDevice { exe: "Discord.exe".into(), pids: vec![1, 2, 3], render: true, id: None, name: String::new(), set: Some("aux".into()) };
        let per = |p: u32, _: bool| match p {
            1 => Some(Some("aux".to_string())),
            2 => Some(Some("speakers".to_string())),
            _ => None,
        };
        let any = |_: Flow, _: Role| None;
        assert_eq!(undo_check(&a, &Live { default_of: &any, app_device: &per, volume: &vol, strict_muted: &no }).unwrap(), vec![1]);
        // A volume the user moved since is theirs.
        let v = Undo::Volume { exe: "x.exe".into(), pid: 4, volume: Some(0.9), mute: None, set_volume: Some(0.3), set_mute: None };
        let at = |_: u32| Some((0.31, false));
        let moved_v = |_: u32| Some((0.8, false));
        assert!(undo_check(&v, &Live { default_of: &any, app_device: &dev, volume: &at, strict_muted: &no }).is_ok());
        assert!(undo_check(&v, &Live { default_of: &any, app_device: &dev, volume: &moved_v, strict_muted: &no }).is_err());
    }

    fn pick(id: &str, name: &str) -> DevicePick {
        DevicePick { id: id.into(), name: name.into() }
    }

    #[test]
    fn fallback_order() {
        let order = vec![pick("arctis", "Arctis"), pick("spk", "Speakers")];
        let active = vec![("spk".to_string(), "Speakers".to_string())];
        assert_eq!(pick_connected(&order, &active).map(|x| x.1), Some("spk".into()));
        let active = vec![("spk".into(), "Speakers".into()), ("arctis".into(), "Arctis".into())];
        assert_eq!(pick_connected(&order, &active).map(|x| x.1), Some("arctis".into()));
        // New id after a driver update, same name.
        let active = vec![("arctis2".to_string(), "arctis".to_string())];
        assert_eq!(pick_connected(&order, &active).map(|x| x.1), Some("arctis2".into()));
        assert!(pick_connected(&order, &[]).is_none());
    }

    #[test]
    fn who_changed_it() {
        assert_eq!(classify(Some(500), None), Cause::Windows);
        assert_eq!(classify(Some(500), Some(100)), Cause::Guard);
        assert_eq!(classify(Some(10_000), None), Cause::User);
        assert_eq!(classify(None, Some(5000)), Cause::User);
        assert_eq!(classify(None, None), Cause::User);
    }

    #[test]
    fn what_to_do() {
        use Decision::*;
        assert_eq!(decide(Cause::Guard, Policy::Ask, false, false), Ignore);
        assert_eq!(decide(Cause::Windows, Policy::Ask, false, false), Ask);
        assert_eq!(decide(Cause::Windows, Policy::Restore, false, false), Restore);
        assert_eq!(decide(Cause::User, Policy::Accept, false, false), Accept);
        // Windows making a new cable the default is always undone...
        assert_eq!(decide(Cause::Windows, Policy::Accept, true, false), Restore);
        // ...but a cable the user picked is the user's business.
        assert_eq!(decide(Cause::User, Policy::Accept, true, false), Accept);
        assert_eq!(decide(Cause::Windows, Policy::Ask, true, true), Ask);
    }

    #[test]
    fn per_item_policy_wins() {
        let mut g = GuardSettings { policy: Policy::Ask, ..Default::default() };
        g.app_mut("Discord.exe").policy = Some(Policy::Restore);
        g.device_rules.push(DeviceRule { device_id: "dev".into(), policy: Policy::Accept });
        assert_eq!(g.policy_for(Some("discord.EXE"), Some("dev")), Policy::Restore);
        assert_eq!(g.policy_for(None, Some("dev")), Policy::Accept);
        assert_eq!(g.policy_for(Some("x.exe"), None), Policy::Ask);
        g.app_mut("Discord.exe").policy = None;
        g.tidy();
        assert!(g.apps.is_empty());
    }

    #[test]
    fn keeping_the_users_windows_pick_makes_it_the_preferred_one() {
        let pk = |id: &str| DevicePick { id: id.into(), name: id.to_uppercase() };
        let mut g = GuardSettings::default();
        g.prefer_first(0, &[0, 1], &pk("tv"));
        assert!(g.defaults.is_empty(), "no preference, nothing to fight: nothing is added");
        g.defaults.push(PreferredDefault { flow: 0, comm: false, order: vec![pk("arctis"), pk("tv")] });
        g.defaults.push(PreferredDefault { flow: 0, comm: true, order: vec![pk("arctis")] });
        g.prefer_first(0, &[0, 1], &pk("tv"));
        assert_eq!(g.defaults[0].order.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(), ["tv", "arctis"]);
        assert_eq!(g.defaults[1].order.len(), 1, "the calls list is untouched by an everyday pick");
        g.prefer_first(0, &[2], &pk("tv"));
        assert_eq!(g.defaults[1].order[0].id, "tv");
    }

    #[test]
    fn preferred_roles() {
        let g = GuardSettings {
            defaults: vec![
                PreferredDefault { flow: 0, comm: false, order: vec![pick("a", "A")] },
                PreferredDefault { flow: 0, comm: true, order: vec![pick("b", "B")] },
            ],
            ..Default::default()
        };
        assert_eq!(g.preferred(0, 1).unwrap().order[0].id, "a");
        assert_eq!(g.preferred(0, 0).unwrap().order[0].id, "a");
        assert_eq!(g.preferred(0, 2).unwrap().order[0].id, "b");
        assert!(g.preferred(1, 0).is_none());
    }

    fn snap(defaults: Vec<SnapDefault>, apps: Vec<SnapApp>) -> Snapshot {
        Snapshot { id: "x".into(), name: None, time: 0, reason: String::new(), defaults, apps, cables: None, guard: None }
    }

    #[test]
    fn diffs_read_plainly() {
        let d = |id: &str, name: &str| SnapDefault { flow: 0, role: 1, id: id.into(), name: name.into() };
        let a = snap(vec![d("1", "Speakers")], vec![]);
        let b = snap(
            vec![d("2", "Headset")],
            vec![SnapApp { exe: "Discord.exe".into(), output: Some(pick("c", "Chat (Lastshot)")), volume: Some(0.5), ..Default::default() }],
        );
        let ch = diff(&a, &b);
        assert_eq!(ch.len(), 3);
        assert_eq!(ch[0].what, "Default playback device (default (multimedia))");
        assert_eq!((ch[0].from.as_str(), ch[0].to.as_str()), ("Speakers", "Headset"));
        assert_eq!(ch[1].what, "Discord plays on");
        assert_eq!(ch[1].from, "Windows' default");
        assert_eq!(ch[2].to, "50%");
        assert!(diff(&b, &b).is_empty());
    }

    #[test]
    fn pruning_keeps_named_and_recent() {
        let day: u64 = 24 * 3600 * 1000;
        let now = 400 * day;
        let mut v: Vec<(String, u64, bool)> = (0..105).map(|i| (format!("a{i}"), now - i as u64 * 1000, false)).collect();
        v.push(("old".into(), now - 31 * day, false));
        v.push(("gaming".into(), now - 300 * day, true));
        let gone = prune(&v, now, AUTO_KEEP, AUTO_MAX_AGE_MS);
        assert_eq!(gone.len(), 6);
        assert!(gone.contains(&"old".to_string()));
        assert!(gone.contains(&"a104".to_string()));
        assert!(!gone.contains(&"gaming".to_string()));
        assert!(!gone.contains(&"a0".to_string()));
    }

    #[test]
    fn names_and_ids() {
        assert_eq!(clean_snapshot_name(" Gaming ").unwrap(), "Gaming");
        assert!(clean_snapshot_name("").is_err());
        assert!(valid_snapshot_id("auto-1731234-ab"));
        assert!(!valid_snapshot_id("../x"));
        assert!(!valid_snapshot_id(""));
    }

    #[test]
    fn log_lines() {
        let e = LogEntry {
            time: 5,
            kind: "default".into(),
            what: "Default playback".into(),
            from: "A".into(),
            to: "B".into(),
            who: Cause::Windows,
            action: "restored".into(),
        };
        let line = serde_json::to_string(&e).unwrap();
        assert!(line.contains("\"who\":\"windows\""));
        let text = format!("{line}\nnot json\n{}\n", line.replace("\"time\":5", "\"time\":6"));
        let v = parse_log(&text, 10);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].time, 6);
        assert_eq!(parse_log(&text, 1).len(), 1);
    }

    #[test]
    fn duck_opens_holds_and_releases() {
        let s = DuckSettings { enabled: true, threshold_db: -30.0, amount_db: 12.0, release_ms: 500 };
        let mut d = Ducker::default();
        let loud = 0.1; // -20 dB
        let between = 0.025; // -32 dB: under the threshold, inside the hysteresis
        let quiet = 0.001; // -60 dB
        for _ in 0..10 {
            d.step(&s, loud, 50);
        }
        assert!(d.active);
        let ducked = 10f32.powf(-12.0 / 20.0);
        assert!((d.gain - ducked).abs() < 0.01, "gain {}", d.gain);
        // Within the hysteresis band it stays down however long.
        for _ in 0..40 {
            d.step(&s, between, 50);
        }
        assert!(d.active);
        // Quiet: stays down for release_ms, then comes back up.
        for _ in 0..9 {
            d.step(&s, quiet, 50);
        }
        assert!(d.active);
        d.step(&s, quiet, 50);
        assert!(!d.active);
        for _ in 0..40 {
            d.step(&s, quiet, 50);
        }
        assert!((d.gain - 1.0).abs() < 0.001);
        // Amount is clamped to 3-30 dB.
        let mut d2 = Ducker::default();
        let s2 = DuckSettings { amount_db: 80.0, ..s.clone() };
        for _ in 0..20 {
            d2.step(&s2, loud, 50);
        }
        assert!((d2.gain - 10f32.powf(-30.0 / 20.0)).abs() < 0.01);
    }
}
