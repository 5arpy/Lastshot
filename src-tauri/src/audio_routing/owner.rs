//! Who a process really is, in the user's words.
//!
//! Several unrelated apps run on the same helper exe: every app built on the
//! Edge WebView2 runtime (Widgets, Teams, Lastshot's own window...) shows up
//! as `msedgewebview2.exe`. A rule "send msedgewebview2.exe to that output"
//! would hit all of them at once, so processes are named by the app that
//! owns them (the first ancestor that is not the shared runtime). Windows'
//! own service hosts (svchost, RuntimeBroker...) belong to no app the user
//! could choose: they are never routed and never listed.

use std::collections::{HashMap, HashSet};

/// One process from the snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcInfo {
    pub pid: u32,
    pub ppid: u32,
    pub exe: String,
}

/// Shared runtimes whose processes belong to whatever app started them.
const RUNTIME_HOSTS: &[&str] = &["msedgewebview2.exe"];

/// Windows' own hosts: not an app the user can choose.
const SYSTEM_HOSTS: &[&str] = &[
    "svchost.exe",
    "runtimebroker.exe",
    "audiodg.exe",
    "applicationframehost.exe",
    "dllhost.exe",
    "wwahost.exe",
    "backgroundtaskhost.exe",
    "sihost.exe",
    "taskhostw.exe",
    "conhost.exe",
    "searchhost.exe",
    "startmenuexperiencehost.exe",
    "shellexperiencehost.exe",
    "textinputhost.exe",
    "systemsettings.exe",
    "csrss.exe",
    "services.exe",
    "wininit.exe",
    "system",
];

pub fn is_runtime_host(exe: &str) -> bool {
    RUNTIME_HOSTS.iter().any(|h| h.eq_ignore_ascii_case(exe))
}

pub fn is_system_host(exe: &str) -> bool {
    SYSTEM_HOSTS.iter().any(|h| h.eq_ignore_ascii_case(exe))
}

/// An exe that is a host for other apps' work: never a rule's target, never
/// listed under its own name.
pub fn is_shared_host(exe: &str) -> bool {
    is_runtime_host(exe) || is_system_host(exe)
}

/// pid → the exe name the user knows it by. A shared-runtime process takes
/// the name of the app that started it; one whose app can't be found keeps
/// the runtime's name (and `is_shared_host` then keeps it out of rules and
/// lists).
pub fn resolve(procs: &[ProcInfo]) -> HashMap<u32, String> {
    let by_pid: HashMap<u32, &ProcInfo> = procs.iter().map(|p| (p.pid, p)).collect();
    let mut out = HashMap::with_capacity(procs.len());
    for p in procs {
        let mut name = p.exe.clone();
        if is_runtime_host(&p.exe) {
            let mut cur = p;
            let mut seen = HashSet::new();
            // Up the parent chain, past every runtime process, to the app.
            while seen.insert(cur.pid) && seen.len() < 32 {
                match by_pid.get(&cur.ppid) {
                    Some(parent) if parent.pid != cur.pid => {
                        if is_runtime_host(&parent.exe) {
                            cur = parent;
                        } else {
                            if !is_system_host(&parent.exe) {
                                name = parent.exe.clone();
                            }
                            break;
                        }
                    }
                    _ => break,
                }
            }
        }
        out.insert(p.pid, name);
    }
    out
}

/// "Widgets.exe" → "Widgets".
pub fn display_name(exe: &str) -> &str {
    let e = exe.trim();
    if e.len() > 4 && e[e.len() - 4..].eq_ignore_ascii_case(".exe") {
        &e[..e.len() - 4]
    } else {
        e
    }
}

/// The exe name of this app (what its own WebView2 children resolve to).
pub fn own_exe() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "lastshot.exe".into())
}

/// A raw Windows error → (what happened, what to try), in plain words.
/// `app` and `device` are the names the user sees.
pub fn plain_error(raw: &str, app: &str, device: &str) -> (String, String) {
    let l = raw.to_ascii_lowercase();
    if l.contains("0x80070057") || l.contains("parameter is incorrect") {
        (
            format!("Windows would not move the sound of {app}"),
            format!("{app} probably chooses its own output. Pick {device} in the sound settings of {app}, or restart {app}"),
        )
    } else if l.contains("0x80070005") || l.contains("access is denied") {
        (
            format!("{app} runs with higher rights than Lastshot"),
            format!("Pick {device} in the sound settings of {app}, or start Lastshot as administrator"),
        )
    } else if l.contains("did not keep") {
        (
            format!("{app} switched itself back"),
            format!("Pick {device} in the sound settings of {app}"),
        )
    } else if l.contains("not available on this windows") {
        (raw.to_string(), "Use Windows' App volume and device preferences instead".to_string())
    } else {
        (format!("Windows refused ({raw})"), format!("Pick {device} in the sound settings of {app}, or restart {app}"))
    }
}

/// Windows' refusal to make `device` the default, in words a person can act
/// on (the raw code stays at the end for a bug report).
pub fn plain_default_error(raw: &str, device: &str) -> String {
    let l = raw.to_ascii_lowercase();
    let dev = if device.trim().is_empty() { "that device" } else { device.trim() };
    let code = |c: &str| l.contains(c);
    let why = if code("0x80070490") || code("element not found") || code("0x88890004") || code("device_invalidated") {
        format!("{dev} is not there any more (unplugged, turned off or renamed by its driver). Plug it in or pick it again from the list.")
    } else if code("0x80070057") || code("parameter is incorrect") {
        format!("Windows did not take {dev} as a default right now. It may have just been plugged in, unplugged or renamed: wait a second and pick it again.")
    } else if code("0x80070005") || code("access is denied") {
        "Something on this PC locks the default device (a work or school policy, or another sound app). Change it in Windows' Sound settings, or close the other app.".to_string()
    } else if code("0x80040154") || code("class not registered") || code("0x80004002") || code("no such interface") {
        "This version of Windows does not let other apps change the default device. Change it in Windows' Sound settings.".to_string()
    } else if code("windows only") {
        "Default devices can only be changed on Windows.".to_string()
    } else {
        format!("Windows refused to make {dev} the default. Try again, or change it in Windows' Sound settings.")
    };
    if raw.trim().is_empty() || code("windows only") {
        why
    } else {
        format!("{why} (Windows said: {})", raw.trim())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_refusals_are_said_in_plain_words() {
        let gone = plain_default_error("Element not found. (0x80070490)", "Headphones (Arctis)");
        assert!(gone.starts_with("Headphones (Arctis) is not there any more"), "{gone}");
        assert!(gone.ends_with("(Windows said: Element not found. (0x80070490))"));
        assert!(plain_default_error("The parameter is incorrect. (0x80070057)", "LG TV").contains("pick it again"));
        assert!(plain_default_error("Access is denied. (0x80070005)", "x").contains("locks the default device"));
        assert!(plain_default_error("Class not registered (0x80040154)", "x").contains("does not let other apps"));
        assert!(plain_default_error("weird", "").starts_with("Windows refused to make that device the default"));
        assert_eq!(plain_default_error("Windows only", "x"), "Default devices can only be changed on Windows.");
    }

    fn p(pid: u32, ppid: u32, exe: &str) -> ProcInfo {
        ProcInfo { pid, ppid, exe: exe.into() }
    }

    #[test]
    fn webview_processes_take_the_name_of_their_app() {
        let procs = vec![
            p(1, 0, "explorer.exe"),
            p(10, 1, "Widgets.exe"),
            p(11, 10, "msedgewebview2.exe"),
            p(12, 11, "msedgewebview2.exe"),
            p(13, 11, "msedgewebview2.exe"),
            p(20, 1, "lastshot.exe"),
            p(21, 20, "msedgewebview2.exe"),
            p(22, 21, "msedgewebview2.exe"),
        ];
        let o = resolve(&procs);
        assert_eq!(o[&12], "Widgets.exe");
        assert_eq!(o[&13], "Widgets.exe");
        assert_eq!(o[&22], "lastshot.exe");
        assert_eq!(o[&10], "Widgets.exe");
    }

    #[test]
    fn an_orphaned_webview_stays_a_shared_host() {
        let o = resolve(&[p(5, 999, "msedgewebview2.exe"), p(6, 5, "msedgewebview2.exe")]);
        assert_eq!(o[&5], "msedgewebview2.exe");
        assert!(is_shared_host(&o[&6]));
        // Started by a Windows service host: also not an app.
        let o = resolve(&[p(1, 0, "svchost.exe"), p(2, 1, "msedgewebview2.exe")]);
        assert!(is_shared_host(&o[&2]));
    }

    #[test]
    fn a_parent_cycle_ends() {
        let o = resolve(&[p(1, 2, "msedgewebview2.exe"), p(2, 1, "msedgewebview2.exe")]);
        assert!(is_shared_host(&o[&1]));
    }

    #[test]
    fn system_hosts_are_not_apps() {
        for h in ["svchost.exe", "RuntimeBroker.exe", "audiodg.exe", "ApplicationFrameHost.exe"] {
            assert!(is_shared_host(h), "{h}");
        }
        assert!(!is_shared_host("Discord.exe"));
        assert!(!is_shared_host("chrome.exe"));
    }

    #[test]
    fn errors_are_in_the_users_words() {
        let (what, fix) = plain_error("The parameter is incorrect. (0x80070057)", "Widgets", "VB1");
        assert!(!what.contains("0x8007"), "{what}");
        assert!(fix.contains("VB1") && fix.contains("Widgets"));
        assert!(!fix.to_lowercase().starts_with("restart widgets"), "a restart alone is not the fix: {fix}");
        assert_eq!(format!("{what}. {fix}."), "Windows would not move the sound of Widgets. Widgets probably chooses its own output. Pick VB1 in the sound settings of Widgets, or restart Widgets.");
        let (w, _) = plain_error("Access is denied. (0x80070005)", "Game", "AUX");
        assert!(w.contains("higher rights"));
        let (w, _) = plain_error("Windows did not keep the setting", "Game", "AUX");
        assert!(w.contains("switched itself back"));
    }

    #[test]
    fn names_lose_the_extension() {
        assert_eq!(display_name("Widgets.exe"), "Widgets");
        assert_eq!(display_name("x"), "x");
    }
}
