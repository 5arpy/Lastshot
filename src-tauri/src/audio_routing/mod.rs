//! The Audio tab: "send this app to that output" (per-app output device),
//! remembered and set again whenever the app starts.
//!
//! The routing itself is the Windows audio policy, so
//! it keeps working with every Lastshot window closed.

pub mod app_output;
pub mod endpoints;
pub mod engine;
pub mod owner;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::commands::AppState;
use app_output::{AudioApp, RenderDevice};

/// "This app always plays on that output."
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOutputRule {
    /// Exe file name, e.g. "Discord.exe".
    pub exe: String,
    /// Endpoint id as IMMDevice::GetId returns it.
    pub device_id: String,
    /// The device's name when it was picked (shown if it is unplugged).
    #[serde(default)]
    pub device_name: String,
}

/// Adds, replaces (Some) or removes (None) the rule for `exe`. Returns true
/// when the list changed.
pub fn upsert_rule(rules: &mut Vec<AppOutputRule>, exe: &str, device: Option<(&str, &str)>) -> bool {
    let before = rules.clone();
    rules.retain(|r| !r.exe.eq_ignore_ascii_case(exe));
    if let Some((id, name)) = device {
        rules.push(AppOutputRule { exe: exe.to_string(), device_id: id.to_string(), device_name: name.to_string() });
        rules.sort_by_cached_key(|a| a.exe.to_lowercase());
    }
    *rules != before
}

/// Plain exe names only ("Discord.exe"), so a rule can never name a path.
pub fn valid_exe(exe: &str) -> bool {
    let e = exe.trim();
    !e.is_empty()
        && e.len() <= 260
        && e.to_ascii_lowercase().ends_with(".exe")
        && !e.contains(['\\', '/', ':', '"', '*', '?', '<', '>', '|'])
        // A shared runtime or Windows service host is not an app: a rule on it would hit unrelated apps.
        && !owner::is_shared_host(e)
}

/// A test copy (LASTSHOT_TEST_INSTANCE=1) never changes the real outputs,
/// defaults or Voicemeeter: they are the real user's.
pub fn blocked() -> bool {
    blocked_for(std::env::var_os("LASTSHOT_TEST_INSTANCE").is_some() || crate::startup::is_test_instance())
}

fn blocked_for(test_copy: bool) -> bool {
    test_copy
}

/// Old rules on a shared host (msedgewebview2.exe hit every app built on
/// it) move out of the active list; kept, not deleted. True when any moved.
pub fn retire_shared_rules(rules: &mut Vec<AppOutputRule>, retired: &mut Vec<AppOutputRule>) -> bool {
    let (old, keep): (Vec<_>, Vec<_>) = std::mem::take(rules).into_iter().partition(|r| owner::is_shared_host(&r.exe));
    *rules = keep;
    let any = !old.is_empty();
    for r in old {
        if !retired.iter().any(|x| x.exe.eq_ignore_ascii_case(&r.exe)) {
            retired.push(r);
        }
    }
    any
}

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Per-app output commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_render_devices() -> Result<Vec<RenderDevice>, String> {
    blocking(app_output::list_render_devices).await
}

#[tauri::command]
pub async fn list_audio_apps() -> Result<Vec<AudioApp>, String> {
    blocking(app_output::list_audio_apps).await
}

/// Reads one process's own output (None = Windows default).
#[tauri::command]
pub async fn get_app_output(pid: u32) -> Result<Option<String>, String> {
    blocking(move || app_output::get_output(pid)).await?
}

/// Sends an app to an output (`device_id`), or back to Windows' default
/// (`None`). Give `exe` to change every running copy of that app and remember
/// the choice (`remember`, default true); or `pid` for one process.
#[tauri::command]
pub async fn set_app_output(
    app: AppHandle,
    state: State<'_, AppState>,
    exe: Option<String>,
    pid: Option<u32>,
    device_id: Option<String>,
    remember: Option<bool>,
) -> Result<u32, String> {
    let device_id = device_id.filter(|d| !d.trim().is_empty());
    let procs = blocking(app_output::processes).await?;
    let exe = match (&exe, pid) {
        (Some(e), _) => e.trim().to_string(),
        (None, Some(p)) => procs
            .iter()
            .find(|(q, _)| *q == p)
            .map(|(_, e)| e.clone())
            .ok_or("That app is not running")?,
        (None, None) => return Err("Pick an app".into()),
    };
    if !valid_exe(&exe) {
        return Err(format!("Not an app name: {exe}"));
    }
    // Only processes that have a playback session can be moved; the rest
    // follow when their sound opens (the rule is remembered).
    let with_sound = blocking(app_output::render_session_pids).await?;
    let pids: Vec<u32> = match pid {
        Some(p) => vec![p],
        None => procs.iter().filter(|(p, e)| e.eq_ignore_ascii_case(&exe) && with_sound.contains(p)).map(|(p, _)| *p).collect(),
    };
    let devices = blocking(app_output::list_render_devices).await?;
    let name = match &device_id {
        Some(id) => Some(
            devices
                .iter()
                .find(|d| &d.id == id)
                .map(|d| d.name.clone())
                .ok_or("That output is not connected")?,
        ),
        None => None,
    };
    let id2 = device_id.clone();
    let pids2 = pids.clone();
    let changed = blocking(move || {
        let mut n = 0u32;
        let mut last_err = None;
        for p in pids2 {
            match app_output::set_output(p, id2.as_deref()) {
                Ok(()) => n += 1,
                Err(e) => last_err = Some(e),
            }
        }
        if n == 0 {
            if let Some(e) = last_err {
                return Err(e);
            }
        }
        Ok(n)
    })
    .await??;
    if remember.unwrap_or(true) {
        let mut s = state.settings.read().clone();
        let dev = device_id.as_deref().zip(name.as_deref());
        if upsert_rule(&mut s.app_outputs, &exe, dev) {
            s.save()?;
            *state.settings.write() = s;
        }
        // Already applied to these processes.
        if let Some(e) = app.try_state::<EngineState>() {
            let mut e = e.lock();
            e.mark_done(&exe, &pids);
            e.resume(&exe);
        }
        crate::audio_guard::rule_changed(&app, &exe);
    }
    Ok(changed)
}

// ---------------------------------------------------------------------------
// Re-apply remembered choices when an app starts
// ---------------------------------------------------------------------------

pub type EngineState = parking_lot::Mutex<engine::Engine>;

/// How sending one process to its remembered output went.
#[derive(Debug, Clone, PartialEq)]
pub enum Attempt {
    /// Still trying: `tries` so far, the first at `since_s`.
    Trying { tries: u32, since_s: u64, last_err: Option<String> },
    Done,
    /// Gave up after the retries, with the last reason.
    Failed(String),
}

/// Retries for about a minute: an app often opens its sound a few seconds
/// after its process starts, and the per-app setting only sticks then.
pub const RETRY_FOR_S: u64 = 60;
pub const RETRY_MAX: u32 = 20;

impl Attempt {
    pub fn new(now_s: u64) -> Self {
        Attempt::Trying { tries: 0, since_s: now_s, last_err: None }
    }

    /// Counts one try: `verified` = it was set and reads back as the rule's device.
    pub fn record(&mut self, result: Result<bool, String>, now_s: u64) {
        let Attempt::Trying { tries, since_s, .. } = self else { return };
        let (tries, since_s) = (*tries + 1, *since_s);
        let err = match result {
            Ok(true) => {
                *self = Attempt::Done;
                return;
            }
            Ok(false) => "Windows did not keep the setting".to_string(),
            Err(e) => e,
        };
        *self = if tries >= RETRY_MAX || now_s.saturating_sub(since_s) >= RETRY_FOR_S {
            Attempt::Failed(err)
        } else {
            Attempt::Trying { tries, since_s, last_err: Some(err) }
        };
    }

    pub fn pending(&self) -> bool {
        matches!(self, Attempt::Trying { .. })
    }
}

/// What the Audio tab shows next to one remembered rule.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleStatus {
    pub exe: String,
    /// "ok" | "trying" | "failed" | "notConnected" | "notRunning".
    pub state: &'static str,
    pub text: String,
}

/// One rule's status from its device and the attempts of its running copies.
pub fn rule_status(rule: &AppOutputRule, connected: bool, attempts: &[&Attempt]) -> RuleStatus {
    let name = if rule.device_name.is_empty() { "its output".to_string() } else { rule.device_name.clone() };
    let app = owner::display_name(&rule.exe);
    let failed = attempts.iter().find_map(|a| if let Attempt::Failed(e) = a { Some(e.as_str()) } else { None });
    let any_done = attempts.iter().any(|a| matches!(a, Attempt::Done));
    let (state, text) = if !connected {
        ("notConnected", format!("{name} is not connected: {app} plays on the Windows default"))
    } else if attempts.is_empty() {
        ("notRunning", format!("Goes to {name} when {app} starts playing"))
    } else if attempts.iter().any(|a| a.pending()) {
        ("trying", format!("Sending {app} to {name}…"))
    } else if let (Some(e), false) = (failed, any_done) {
        let (what, fix) = owner::plain_error(e, app, &name);
        ("failed", format!("{what}. {fix}."))
    } else {
        ("ok", format!("{app} plays on {name}"))
    };
    RuleStatus { exe: rule.exe.clone(), state, text }
}

/// Each remembered rule's state now (for the Audio tab).
#[tauri::command]
pub async fn app_output_status(app: AppHandle) -> Result<Vec<RuleStatus>, String> {
    blocking(move || {
        let rules = app.state::<AppState>().settings.read().app_outputs.clone();
        if rules.is_empty() {
            return Vec::new();
        }
        let connected: std::collections::HashSet<String> = app_output::list_render_devices().into_iter().map(|d| d.id).collect();
        let eng = app.state::<EngineState>();
        let eng = eng.lock();
        rules.iter().map(|r| rule_status(r, connected.contains(&r.device_id), &eng.for_exe(&r.exe))).collect()
    })
    .await
}

/// "Try again" after a rule failed: forget how it went and start over.
#[tauri::command]
pub fn app_output_retry(app: AppHandle, exe: String) {
    if let Some(e) = app.try_state::<EngineState>() {
        let mut e = e.lock();
        e.retry(&exe);
        e.resume(&exe);
    }
}

/// Names of the old rules that were moved aside (a shared runtime hit
/// unrelated apps), while the one-time notice is still showing.
#[tauri::command]
pub fn app_output_notice(state: State<'_, AppState>) -> Vec<String> {
    let s = state.settings.read();
    if s.app_outputs_notice {
        s.app_outputs_retired.iter().map(|r| owner::display_name(&r.exe).to_string()).collect()
    } else {
        Vec::new()
    }
}

#[tauri::command]
pub fn app_output_notice_dismiss(state: State<'_, AppState>) -> Result<(), String> {
    let mut s = state.settings.read().clone();
    s.app_outputs_notice = false;
    s.save()?;
    *state.settings.write() = s;
    Ok(())
}

/// The real Windows, behind `AudioLayer`.
struct WinLayer;

impl engine::AudioLayer for WinLayer {
    fn processes(&self) -> Vec<(u32, String)> {
        app_output::processes()
    }
    fn render_session_pids(&self) -> std::collections::HashSet<u32> {
        app_output::render_session_pids()
    }
    fn connected_outputs(&self) -> std::collections::HashSet<String> {
        app_output::list_render_devices().into_iter().map(|d| d.id).collect()
    }
    fn get_output(&self, pid: u32) -> Result<Option<String>, String> {
        app_output::get_output(pid)
    }
    fn set_output(&self, pid: u32, id: &str) -> Result<(), String> {
        // Also refused at the lowest layer; stated here so the rule is readable.
        if blocked() {
            return Err("A test copy never changes the real outputs".into());
        }
        app_output::set_output(pid, Some(id))
    }
}

/// Every 3 s, while any app has a remembered output: one process snapshot
/// (sessions and devices are listed only when a ruled process is not yet
/// where it belongs). A process is tried only while it has a playback
/// session, with growing waits between failures; after about a minute the
/// Audio tab says plainly why it did not switch and what to try.
pub fn start_watcher(app: &AppHandle) {
    app.manage::<EngineState>(Default::default());
    // Rules on a shared runtime (msedgewebview2.exe) hit unrelated apps:
    // moved aside once, with a notice.
    if let Some(state) = app.try_state::<AppState>() {
        let mut s = state.settings.read().clone();
        let mut retired = std::mem::take(&mut s.app_outputs_retired);
        if retire_shared_rules(&mut s.app_outputs, &mut retired) {
            s.app_outputs_notice = true;
            log::info!("[lastshot] old per-app output rules on a shared runtime were moved aside");
        }
        let changed = retired.len() != state.settings.read().app_outputs_retired.len();
        s.app_outputs_retired = retired;
        if changed {
            if let Err(e) = s.save() {
                log::warn!("[lastshot] could not save the moved-aside rules: {e}");
            }
            *state.settings.write() = s;
        }
    }
    let h = app.clone();
    let t0 = std::time::Instant::now();
    std::thread::Builder::new()
        .name("app-output-watch".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(3));
            let Some(state) = h.try_state::<AppState>() else { break };
            let rules = state.settings.read().app_outputs.clone();
            if rules.is_empty() {
                continue;
            }
            let now_s = t0.elapsed().as_secs();
            let outcomes = h.state::<EngineState>().lock().tick(&rules, &WinLayer, now_s);
            for o in outcomes {
                match o {
                    engine::Outcome::Sent { exe, pid, from, device_id, device_name } => {
                        log::info!("[lastshot] {exe} ({pid}) sent to {device_name}");
                        crate::audio_guard::note_rule_change(
                            &h,
                            format!("Sent {} to {} (your rule)", owner::display_name(&exe), device_name),
                            crate::audio_guard::Undo::AppDevice { exe: exe.clone(), pids: vec![pid], render: true, id: from, name: String::new(), set: Some(device_id) },
                        );
                    }
                    engine::Outcome::Failed { exe, pid, device_name, reason } => {
                        log::warn!("[lastshot] {exe} ({pid}) did not switch to {device_name}: {reason}");
                    }
                }
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_are_one_per_app() {
        let mut r = Vec::new();
        assert!(upsert_rule(&mut r, "Discord.exe", Some(("id1", "AUX"))));
        assert!(upsert_rule(&mut r, "spotify.exe", Some(("id2", "VAIO3"))));
        assert!(!upsert_rule(&mut r, "Discord.exe", Some(("id1", "AUX"))));
        assert!(upsert_rule(&mut r, "discord.EXE", Some(("id3", "Input"))));
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].device_id, "id3");
        assert!(upsert_rule(&mut r, "DISCORD.exe", None));
        assert_eq!(r.len(), 1);
        assert!(!upsert_rule(&mut r, "nothing.exe", None));
    }

    #[test]
    fn a_rule_is_retried_then_says_it_did_not_switch() {
        let mut a = Attempt::new(100);
        a.record(Err("not yet".into()), 103);
        assert!(a.pending(), "one failure is not the end: the app may not have opened its sound yet");
        a.record(Ok(false), 106);
        assert!(a.pending());
        a.record(Ok(true), 109);
        assert_eq!(a, Attempt::Done);
        let mut b = Attempt::new(0);
        b.record(Err("x".into()), 10);
        b.record(Err("access denied".into()), RETRY_FOR_S);
        assert_eq!(b, Attempt::Failed("access denied".into()));
        let mut c = Attempt::new(0);
        for _ in 0..RETRY_MAX {
            c.record(Ok(false), 1);
        }
        assert!(matches!(c, Attempt::Failed(_)));
    }

    #[test]
    fn every_rule_says_where_the_app_plays() {
        let r = AppOutputRule { exe: "Discord.exe".into(), device_id: "id".into(), device_name: "AUX".into() };
        assert_eq!(rule_status(&r, false, &[]).state, "notConnected");
        assert!(rule_status(&r, false, &[]).text.contains("Windows default"));
        assert_eq!(rule_status(&r, true, &[]).state, "notRunning");
        let (t, d, f) = (Attempt::new(0), Attempt::Done, Attempt::Failed("denied".into()));
        assert_eq!(rule_status(&r, true, &[&t]).state, "trying");
        assert_eq!(rule_status(&r, true, &[&d]).text, "Discord plays on AUX");
        // One process on its output is enough: the app plays there.
        assert_eq!(rule_status(&r, true, &[&d, &f]).state, "ok");
        let s = rule_status(&r, true, &[&f]);
        assert_eq!(s.state, "failed");
        assert!(s.text.contains("AUX") && s.text.contains("Discord"), "{}", s.text);
        let hard = Attempt::Failed("The parameter is incorrect. (0x80070057)".into());
        let s = rule_status(&r, true, &[&hard]);
        assert!(!s.text.contains("0x8007") && !s.text.contains("parameter is incorrect"), "{}", s.text);
    }

    #[test]
    fn a_test_copy_never_changes_real_outputs() {
        assert!(blocked_for(true));
        assert!(!blocked_for(false));
        // Every write path goes through the guard.
        assert!(include_str!("app_output.rs").contains("super::super::blocked()"));
        assert!(include_str!("endpoints.rs").contains("crate::audio_routing::blocked()"));
        assert!(include_str!("mod.rs").contains("if blocked()"));
    }

    #[test]
    fn old_shared_runtime_rules_are_moved_aside_not_deleted() {
        let mut rules = vec![
            AppOutputRule { exe: "msedgewebview2.exe".into(), device_id: "VB1".into(), device_name: "VB1".into() },
            AppOutputRule { exe: "Discord.exe".into(), device_id: "AUX".into(), device_name: "AUX".into() },
        ];
        let mut retired = Vec::new();
        assert!(retire_shared_rules(&mut rules, &mut retired));
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].exe, "Discord.exe");
        assert_eq!(retired.len(), 1);
        assert!(!retire_shared_rules(&mut rules, &mut retired), "second run changes nothing");
    }

    #[test]
    fn only_plain_exe_names() {
        assert!(!valid_exe("msedgewebview2.exe"));
        assert!(!valid_exe("svchost.exe"));
        assert!(valid_exe("Discord.exe"));
        assert!(valid_exe("lastshot-tone.exe"));
        assert!(!valid_exe(r"C:\Windows\x.exe"));
        assert!(!valid_exe("x.dll"));
        assert!(!valid_exe(""));
        assert!(!valid_exe("a/b.exe"));
    }
}
