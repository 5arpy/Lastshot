//! The Audio tab: a simple remote for Voicemeeter, plus "send this app to
//! that output" (per-app output device), remembered and set again whenever
//! the app starts.
//!
//! The routing itself is Voicemeeter's engine and Windows' audio policy, so
//! it keeps working with every Lastshot window closed.

pub mod app_output;
pub mod endpoints;
pub mod voicemeeter;

use std::collections::HashSet;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::commands::AppState;
use app_output::{AudioApp, RenderDevice};
use voicemeeter::{VmLevels, VmStatus};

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
}

// ---------------------------------------------------------------------------
// Voicemeeter commands
// ---------------------------------------------------------------------------

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn vm_status() -> Result<VmStatus, String> {
    blocking(voicemeeter::status).await
}

#[tauri::command]
pub async fn vm_levels() -> Result<VmLevels, String> {
    blocking(voicemeeter::levels).await
}

/// Sets one whitelisted parameter (see `voicemeeter::check_param`).
#[tauri::command]
pub async fn vm_set(param: String, value: serde_json::Value) -> Result<(), String> {
    blocking(move || voicemeeter::set(&param, &value)).await?
}

#[tauri::command]
pub async fn vm_launch() -> Result<(), String> {
    blocking(voicemeeter::launch).await?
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
    let pids: Vec<u32> = match pid {
        Some(p) => vec![p],
        None => procs.iter().filter(|(_, e)| e.eq_ignore_ascii_case(&exe)).map(|(p, _)| *p).collect(),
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
        applied(&app).lock().extend(pids.iter().map(|p| (*p, exe.to_lowercase())));
        if let Some(at) = app.try_state::<Attempts>() {
            let mut at = at.lock();
            for p in &pids {
                at.insert(*p, (exe.clone(), Attempt::Done));
            }
        }
    }
    Ok(changed)
}

// ---------------------------------------------------------------------------
// Re-apply remembered choices when an app starts
// ---------------------------------------------------------------------------

type Applied = parking_lot::Mutex<HashSet<(u32, String)>>;

fn applied(app: &AppHandle) -> &Applied {
    app.state::<Applied>().inner()
}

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
    let app = rule.exe.strip_suffix(".exe").or_else(|| rule.exe.strip_suffix(".EXE")).unwrap_or(&rule.exe);
    let (state, text) = if !connected {
        ("notConnected", format!("{name} is not connected: {app} plays on the Windows default"))
    } else if attempts.is_empty() {
        ("notRunning", format!("Goes to {name} when {app} starts"))
    } else if let Some(Attempt::Failed(e)) = attempts.iter().find(|a| matches!(a, Attempt::Failed(_))) {
        ("failed", format!("{app} did not switch to {name} ({e}). Restart {app}, or pick the output in its own settings"))
    } else if attempts.iter().any(|a| a.pending()) {
        ("trying", format!("Sending {app} to {name}…"))
    } else {
        ("ok", format!("{app} plays on {name}"))
    };
    RuleStatus { exe: rule.exe.clone(), state, text }
}

type Attempts = parking_lot::Mutex<std::collections::HashMap<u32, (String, Attempt)>>;

/// Each remembered rule's state now (for the Audio tab).
#[tauri::command]
pub async fn app_output_status(app: AppHandle) -> Result<Vec<RuleStatus>, String> {
    blocking(move || {
        let rules = app.state::<AppState>().settings.read().app_outputs.clone();
        if rules.is_empty() {
            return Vec::new();
        }
        let connected: HashSet<String> = app_output::list_render_devices().into_iter().map(|d| d.id).collect();
        let at = app.state::<Attempts>();
        let at = at.lock();
        rules
            .iter()
            .map(|r| {
                let mine: Vec<&Attempt> = at.values().filter(|(e, _)| e.eq_ignore_ascii_case(&r.exe)).map(|(_, a)| a).collect();
                rule_status(r, connected.contains(&r.device_id), &mine)
            })
            .collect()
    })
    .await
}

/// Every 3 s, while any app has a remembered output: one process snapshot
/// (no COM unless a process of a listed app is new or still being retried).
/// A new process is tried until its setting reads back right, for about a
/// minute; then the Audio tab says it did not switch, with what to do.
pub fn start_watcher(app: &AppHandle) {
    app.manage::<Applied>(Default::default());
    app.manage::<Attempts>(Default::default());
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
            let procs = app_output::processes();
            let done = applied(&h);
            let attempts = h.state::<Attempts>();
            // Forget processes that ended.
            {
                let alive: HashSet<u32> = procs.iter().map(|(p, _)| *p).collect();
                done.lock().retain(|(p, _)| alive.contains(p));
                attempts.lock().retain(|p, _| alive.contains(p));
            }
            let mut connected: Option<HashSet<String>> = None;
            for (pid, exe) in &procs {
                let Some(rule) = rules.iter().find(|r| r.exe.eq_ignore_ascii_case(exe)) else { continue };
                let key = (*pid, exe.to_lowercase());
                if done.lock().contains(&key) && !attempts.lock().get(pid).is_some_and(|a| a.1.pending()) {
                    continue;
                }
                done.lock().insert(key);
                let conn = connected.get_or_insert_with(|| app_output::list_render_devices().into_iter().map(|d| d.id).collect());
                if !conn.contains(&rule.device_id) {
                    // Not plugged in: nothing to try (it plays on the Windows
                    // default); tried again once the device is back.
                    attempts.lock().remove(pid);
                    done.lock().remove(&(*pid, exe.to_lowercase()));
                    continue;
                }
                let before = app_output::get_output(*pid).ok().flatten();
                if before.as_deref() == Some(rule.device_id.as_str()) {
                    attempts.lock().insert(*pid, (exe.clone(), Attempt::Done));
                    continue;
                }
                let result = app_output::set_output(*pid, Some(&rule.device_id))
                    .map(|()| app_output::get_output(*pid).ok().flatten().as_deref() == Some(rule.device_id.as_str()));
                let mut at = attempts.lock();
                let entry = at.entry(*pid).or_insert_with(|| (exe.clone(), Attempt::new(now_s)));
                entry.1.record(result, now_s);
                match &entry.1 {
                    Attempt::Done => {
                        log::info!("[lastshot] {exe} ({pid}) sent to {}", rule.device_name);
                        drop(at);
                        crate::audio_guard::note_rule_change(
                            &h,
                            format!("Sent {} to {} (your rule)", exe.trim_end_matches(".exe"), rule.device_name),
                            crate::audio_guard::Undo::AppDevice { exe: exe.clone(), pids: vec![*pid], render: true, id: before, name: String::new(), set: Some(rule.device_id.clone()) },
                        );
                    }
                    Attempt::Failed(e) => log::warn!("[lastshot] {exe} ({pid}) did not switch to {}: {e}", rule.device_name),
                    Attempt::Trying { .. } => {}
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
        let s = rule_status(&r, true, &[&d, &f]);
        assert_eq!(s.state, "failed");
        assert!(s.text.contains("Restart Discord"), "{}", s.text);
    }

    #[test]
    fn only_plain_exe_names() {
        assert!(valid_exe("Discord.exe"));
        assert!(valid_exe("lastshot-tone.exe"));
        assert!(!valid_exe(r"C:\Windows\x.exe"));
        assert!(!valid_exe("x.dll"));
        assert!(!valid_exe(""));
        assert!(!valid_exe("a/b.exe"));
    }
}
