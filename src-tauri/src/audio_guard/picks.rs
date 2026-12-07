//! An app that picks its own device (Discord's Output Device, OBS monitoring, a
//! browser's site, a game): some of its sessions sit on the output Windows
//! routes it to, others on another one. That is not a mistake of Windows and
//! not something Lastshot can move from outside, so the guard must neither
//! "fix" it every 3 s (the 2026-12-06 loop: ask, mute, unmute, ask again) nor
//! count the app twice as misplaced. Pure, so the timeline is a test.

use std::collections::{HashMap, HashSet};

/// One session as the guard sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct Sess<'a> {
    pub pid: u32,
    pub device: &'a str,
}

/// The sessions of one app that sit on another output than its route while the
/// app is ALSO on the route: its own choice. `route` is where Windows (the
/// per-app setting, else the rule, else the default) sends it.
pub fn own_picks(route: &str, outputs: &[String]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for o in outputs {
        if !seen.contains(o) {
            seen.push(o.clone());
        }
    }
    if seen.len() < 2 {
        return Vec::new();
    }
    if seen.iter().any(|o| o == route) {
        seen.retain(|o| o != route);
    }
    seen
}

/// True when this session is the app's own choice and must be left alone: its
/// Windows setting is already `want` and a session of the same app is on `want`
/// (so Windows does route it there; this stream is picked by the app).
pub fn is_own_pick(device: &str, want: &str, routed: Option<&str>, exe_devices: &[&str]) -> bool {
    device != want && routed == Some(want) && exe_devices.contains(&want)
}

/// The guard's "dealt with this exact situation" memory, per (process, kind).
#[derive(Default)]
pub struct Handled {
    seen: HashMap<(u32, bool), String>,
}

impl Handled {
    /// First time this process sits on this wrong device: true (act once).
    pub fn first(&mut self, pid: u32, render: bool, device: &str) -> bool {
        if self.seen.get(&(pid, render)).map(String::as_str) == Some(device) {
            return false;
        }
        self.seen.insert((pid, render), device.to_string());
        true
    }

    /// A pass over every session: a process is forgotten only when NONE of its
    /// sessions is off the route any more. (One session back on the route must not
    /// reset its sibling: that was the loop.)
    pub fn settle(&mut self, off_route: &HashSet<(u32, bool)>) {
        self.seen.retain(|k, _| off_route.contains(k));
    }

    pub fn alive(&mut self, alive: &HashSet<u32>) {
        self.seen.retain(|(p, _), _| alive.contains(p));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio_guard::calm::{Calm, Pair, Verdict};

    fn s(pid: u32, device: &str) -> Sess<'_> {
        Sess { pid, device }
    }

    #[test]
    fn two_outputs_with_one_on_the_route_is_the_apps_own_choice() {
        let o = |a: &[&str]| a.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(own_picks("VB1", &o(&["VB1", "VB3"])), o(&["VB3"]));
        assert_eq!(own_picks("VB1", &o(&["VB3", "VB1", "VB3"])), o(&["VB3"]));
        assert!(own_picks("VB1", &o(&["VB1"])).is_empty());
        assert!(own_picks("VB1", &o(&["VB3"])).is_empty(), "one output only: a move that did not happen, not a pick");
        assert_eq!(own_picks("VB1", &o(&["VB3", "AUX"])).len(), 2, "neither is the route: both are the app's own");
    }

    #[test]
    fn only_a_right_setting_with_a_sibling_on_the_route_is_left_alone() {
        assert!(is_own_pick("VB3", "VB1", Some("VB1"), &["VB1", "VB3"]));
        assert!(!is_own_pick("VB3", "VB1", Some("VB3"), &["VB1", "VB3"]), "Windows setting wrong: fix it");
        assert!(!is_own_pick("VB3", "VB1", Some("VB1"), &["VB3"]), "nothing on the route: Windows has not moved it yet");
        assert!(!is_own_pick("VB1", "VB1", Some("VB1"), &["VB1", "VB3"]), "the session on the route is fine");
    }

    /// The user's Discord, 30 s: one process with a session on VB1 (the route)
    /// and one on VB3 (its Output Device), checked every 3 s exactly like
    /// `check_apps`. Nothing may be asked, muted or fixed, not even once.
    #[test]
    fn discord_on_two_outputs_is_never_acted_on_in_30_seconds() {
        let mut calm = Calm::default();
        let mut handled = Handled::default();
        let mut acts = 0;
        for tick in 0..=10u64 {
            let now = tick * 3_000;
            let sessions = [s(7, "VB3"), s(7, "VB1")];
            let devs: Vec<&str> = sessions.iter().map(|x| x.device).collect();
            let mut off = HashSet::new();
            let mut present = HashSet::new();
            for x in &sessions {
                if x.device == "VB1" {
                    continue;
                }
                off.insert((x.pid, true));
                if is_own_pick(x.device, "VB1", Some("VB1"), &devs) {
                    continue;
                }
                let p = Pair::new("Discord.exe", true, "VB1", x.device);
                present.insert(p.clone());
                if calm.observe(now, &p) == Verdict::Act && handled.first(x.pid, true, x.device) {
                    acts += 1;
                }
            }
            handled.settle(&off);
            calm.sweep(now, &present);
        }
        assert_eq!(acts, 0);
    }

    /// The old loop, kept as the proof of the bug: a sibling on the route reset `handled`
    /// each pass, so the wrong session was "new" every time.
    #[test]
    fn the_sibling_on_the_route_does_not_reset_the_memory() {
        let mut calm = Calm::default();
        let mut handled = Handled::default();
        let mut acts = 0;
        for tick in 0..=10u64 {
            let now = tick * 3_000;
            // Setting is WRONG here (not an own pick), so the guard may act, but once.
            let sessions = [s(7, "VB3"), s(7, "VB1")];
            let mut off = HashSet::new();
            let mut present = HashSet::new();
            for x in &sessions {
                if x.device == "VB1" {
                    continue;
                }
                off.insert((x.pid, true));
                let p = Pair::new("Discord.exe", true, "VB1", x.device);
                present.insert(p.clone());
                if calm.observe(now, &p) == Verdict::Act && handled.first(x.pid, true, x.device) {
                    acts += 1;
                }
            }
            handled.settle(&off);
            calm.sweep(now, &present);
        }
        assert_eq!(acts, 1, "once, not every 3 seconds");
    }

    #[test]
    fn a_process_that_ends_is_forgotten() {
        let mut h = Handled::default();
        assert!(h.first(1, true, "VB3"));
        h.alive(&HashSet::new());
        assert!(h.first(1, true, "VB3"));
    }
}
