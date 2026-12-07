//! The "send this app to that output" rules, applied.
//!
//! All Windows calls sit behind `AudioLayer`, so the logic (which processes a
//! rule may touch, retries, backoff, who is paused) is proven over a fake
//! layer. The real layer refuses every write in a test copy.

use std::collections::{HashMap, HashSet};

use super::owner;
use super::{Attempt, AppOutputRule};

/// What the engine needs from Windows.
pub trait AudioLayer {
    /// Every process as (pid, exe the user knows it by); WebView2 helpers are
    /// already named after their app.
    fn processes(&self) -> Vec<(u32, String)>;
    /// Pids that have a playback session right now.
    fn render_session_pids(&self) -> HashSet<u32>;
    /// Ids of the connected outputs.
    fn connected_outputs(&self) -> HashSet<String>;
    fn get_output(&self, pid: u32) -> Result<Option<String>, String>;
    fn set_output(&self, pid: u32, id: &str) -> Result<(), String>;
}

/// What happened in one tick, for the log and the change list.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Sent { exe: String, pid: u32, from: Option<String>, device_id: String, device_name: String },
    Failed { exe: String, pid: u32, device_name: String, reason: String },
}

#[derive(Default)]
pub struct Engine {
    /// pid → (app, how sending it went).
    pub attempts: HashMap<u32, (String, Attempt)>,
    /// (pid, app) already dealt with.
    applied: HashSet<(u32, String)>,
    /// pid → the second (engine clock) before which it is not tried again.
    next_try: HashMap<u32, u64>,
    /// Apps (lower case) left alone for this run.
    paused: HashSet<String>,
}

/// Seconds to wait after the `tries`-th failure: 3, 6, 12, 24, then 30.
pub fn backoff_s(tries: u32) -> u64 {
    (3u64 << tries.saturating_sub(1).min(4)).min(30)
}

impl Engine {
    pub fn pause(&mut self, exe: &str) {
        self.paused.insert(exe.to_lowercase());
    }

    pub fn resume(&mut self, exe: &str) {
        self.paused.remove(&exe.to_lowercase());
    }

    pub fn is_paused(&self, exe: &str) -> bool {
        self.paused.contains(&exe.to_lowercase())
    }

    /// The user (or a rule edit) already put these processes where they belong.
    pub fn mark_done(&mut self, exe: &str, pids: &[u32]) {
        for p in pids {
            self.applied.insert((*p, exe.to_lowercase()));
            self.attempts.insert(*p, (exe.to_string(), Attempt::Done));
        }
    }

    /// "Try again": forget how it went for every process of `exe`.
    pub fn retry(&mut self, exe: &str) {
        let pids: Vec<u32> = self.attempts.iter().filter(|(_, (e, _))| e.eq_ignore_ascii_case(exe)).map(|(p, _)| *p).collect();
        for p in pids {
            self.attempts.remove(&p);
            self.next_try.remove(&p);
            self.applied.remove(&(p, exe.to_lowercase()));
        }
    }

    /// The attempts of one app's running processes.
    pub fn for_exe(&self, exe: &str) -> Vec<&Attempt> {
        self.attempts.values().filter(|(e, _)| e.eq_ignore_ascii_case(exe)).map(|(_, a)| a).collect()
    }

    /// One pass: sends every process that has a playback session and a rule
    /// to the rule's output. Processes without a session are left alone
    /// (nothing to move, nothing to report); they are picked up when their
    /// sound opens.
    pub fn tick(&mut self, rules: &[AppOutputRule], layer: &dyn AudioLayer, now_s: u64) -> Vec<Outcome> {
        let mut out = Vec::new();
        if rules.is_empty() {
            return out;
        }
        let procs = layer.processes();
        {
            let alive: HashSet<u32> = procs.iter().map(|(p, _)| *p).collect();
            self.applied.retain(|(p, _)| alive.contains(p));
            self.attempts.retain(|p, _| alive.contains(p));
            self.next_try.retain(|p, _| alive.contains(p));
        }
        let mut sessions: Option<HashSet<u32>> = None;
        let mut connected: Option<HashSet<String>> = None;
        let own = crate::audio_self::own_pids();
        for (pid, exe) in &procs {
            if own.contains(pid) || owner::is_shared_host(exe) {
                continue;
            }
            let Some(rule) = rules.iter().find(|r| r.exe.eq_ignore_ascii_case(exe)) else { continue };
            if self.is_paused(exe) {
                continue;
            }
            let key = (*pid, exe.to_lowercase());
            let pending = self.attempts.get(pid).is_some_and(|a| a.1.pending());
            if self.applied.contains(&key) && !pending {
                continue;
            }
            // Only a process that has a playback session can be moved.
            let has_session = sessions.get_or_insert_with(|| layer.render_session_pids()).contains(pid);
            if !has_session {
                continue;
            }
            if self.next_try.get(pid).is_some_and(|t| *t > now_s) {
                continue;
            }
            let conn = connected.get_or_insert_with(|| layer.connected_outputs());
            if !conn.contains(&rule.device_id) {
                // Not plugged in: it plays on the Windows default; tried
                // again once the device is back.
                self.attempts.remove(pid);
                self.applied.remove(&key);
                continue;
            }
            self.applied.insert(key);
            let before = layer.get_output(*pid).ok().flatten();
            if before.as_deref() == Some(rule.device_id.as_str()) {
                self.attempts.insert(*pid, (exe.clone(), Attempt::Done));
                continue;
            }
            let result = layer
                .set_output(*pid, &rule.device_id)
                .map(|()| layer.get_output(*pid).ok().flatten().as_deref() == Some(rule.device_id.as_str()));
            let entry = self.attempts.entry(*pid).or_insert_with(|| (exe.clone(), Attempt::new(now_s)));
            entry.1.record(result, now_s);
            match &entry.1 {
                Attempt::Done => out.push(Outcome::Sent {
                    exe: exe.clone(),
                    pid: *pid,
                    from: before,
                    device_id: rule.device_id.clone(),
                    device_name: rule.device_name.clone(),
                }),
                Attempt::Failed(e) => out.push(Outcome::Failed {
                    exe: exe.clone(),
                    pid: *pid,
                    device_name: rule.device_name.clone(),
                    reason: e.clone(),
                }),
                Attempt::Trying { tries, .. } => {
                    self.next_try.insert(*pid, now_s + backoff_s(*tries));
                }
            }
        }
        out
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::cell::RefCell;

    /// A pretend Windows: processes, sessions, per-process outputs, and the
    /// answers `set_output` gives.
    #[derive(Default)]
    pub struct Fake {
        pub procs: RefCell<Vec<(u32, String)>>,
        pub sessions: RefCell<HashSet<u32>>,
        pub devices: RefCell<HashSet<String>>,
        pub output: RefCell<HashMap<u32, String>>,
        /// pids whose set_output answers E_INVALIDARG.
        pub invalid: RefCell<HashSet<u32>>,
        /// pids that put themselves back right after being set.
        pub stubborn: RefCell<HashSet<u32>>,
        pub set_calls: RefCell<Vec<u32>>,
    }

    impl AudioLayer for Fake {
        fn processes(&self) -> Vec<(u32, String)> {
            self.procs.borrow().clone()
        }
        fn render_session_pids(&self) -> HashSet<u32> {
            self.sessions.borrow().clone()
        }
        fn connected_outputs(&self) -> HashSet<String> {
            self.devices.borrow().clone()
        }
        fn get_output(&self, pid: u32) -> Result<Option<String>, String> {
            Ok(self.output.borrow().get(&pid).cloned())
        }
        fn set_output(&self, pid: u32, id: &str) -> Result<(), String> {
            self.set_calls.borrow_mut().push(pid);
            if self.invalid.borrow().contains(&pid) {
                return Err("The parameter is incorrect. (0x80070057)".into());
            }
            if !self.stubborn.borrow().contains(&pid) {
                self.output.borrow_mut().insert(pid, id.to_string());
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::Fake;
    use super::*;

    fn rule(exe: &str, id: &str, name: &str) -> AppOutputRule {
        AppOutputRule { exe: exe.into(), device_id: id.into(), device_name: name.into() }
    }

    /// The user's case: Widgets on VB1 and VB3 sessions, GPU / utility
    /// processes without any session, Lastshot's own WebView2 beside them,
    /// and one process Windows answers E_INVALIDARG for.
    fn users_pc() -> Fake {
        let f = Fake::default();
        *f.procs.borrow_mut() = vec![
            (100, "Widgets.exe".into()),
            (101, "Widgets.exe".into()), // renderer with a session on VB1
            (102, "Widgets.exe".into()), // GPU process: no session
            (103, "Widgets.exe".into()), // utility: no session, would say E_INVALIDARG
            (200, "lastshot.exe".into()),
            (201, "lastshot.exe".into()), // Lastshot's own WebView2, session on VB3
            (300, "Discord.exe".into()),
            (900, "svchost.exe".into()),
        ];
        *f.sessions.borrow_mut() = [101, 201, 300, 900].into();
        *f.devices.borrow_mut() = ["VB1".to_string(), "VB3".to_string(), "AUX".to_string()].into();
        f.output.borrow_mut().extend([(101, "VB3".to_string()), (201, "VB3".to_string())]);
        f.invalid.borrow_mut().insert(103);
        f
    }

    #[test]
    fn a_rule_moves_only_that_apps_processes_that_have_a_session() {
        let f = users_pc();
        let mut e = Engine::default();
        let rules = [rule("Widgets.exe", "VB1", "VB1 (VB-Audio Voicemeeter VAIO)")];
        let out = e.tick(&rules, &f, 0);
        assert_eq!(f.set_calls.borrow().as_slice(), &[101], "only the process with a session");
        assert!(matches!(out.as_slice(), [Outcome::Sent { pid: 101, .. }]));
        assert_eq!(f.output.borrow()[&201], "VB3", "Lastshot's own window is untouched");
        assert!(out.iter().all(|o| !matches!(o, Outcome::Failed { .. })), "no red error for processes without sound");
    }

    #[test]
    fn a_process_that_opens_its_sound_later_is_picked_up_without_an_error() {
        let f = users_pc();
        let mut e = Engine::default();
        let rules = [rule("Widgets.exe", "VB1", "VB1")];
        e.tick(&rules, &f, 0);
        f.sessions.borrow_mut().insert(102);
        let out = e.tick(&rules, &f, 3);
        assert!(matches!(out.as_slice(), [Outcome::Sent { pid: 102, .. }]));
        assert!(!e.for_exe("Widgets.exe").iter().any(|a| matches!(a, Attempt::Failed(_))));
    }

    #[test]
    fn a_shared_host_is_never_routed_even_with_a_rule() {
        let f = users_pc();
        let mut e = Engine::default();
        e.tick(&[rule("svchost.exe", "VB1", "VB1"), rule("msedgewebview2.exe", "VB1", "VB1")], &f, 0);
        assert!(f.set_calls.borrow().is_empty());
    }

    #[test]
    fn e_invalidarg_on_a_real_session_backs_off_then_fails_in_plain_words() {
        let f = users_pc();
        f.sessions.borrow_mut().insert(103);
        let mut e = Engine::default();
        let rules = [rule("Widgets.exe", "VB1", "VB1")];
        e.tick(&rules, &f, 0);
        let calls = |f: &Fake| f.set_calls.borrow().iter().filter(|p| **p == 103).count();
        assert_eq!(calls(&f), 1);
        e.tick(&rules, &f, 1); // inside the backoff
        e.tick(&rules, &f, 2);
        assert_eq!(calls(&f), 1, "backoff: not hammered every tick");
        e.tick(&rules, &f, 4);
        assert_eq!(calls(&f), 2);
        e.tick(&rules, &f, 100);
        assert!(e.for_exe("Widgets.exe").iter().any(|a| matches!(a, Attempt::Failed(_))));
    }

    #[test]
    fn a_stubborn_app_ends_in_failed_not_in_a_loop() {
        let f = users_pc();
        f.stubborn.borrow_mut().insert(300);
        let mut e = Engine::default();
        let rules = [rule("Discord.exe", "AUX", "AUX")];
        let mut now = 0;
        let mut failed = false;
        for _ in 0..200 {
            let out = e.tick(&rules, &f, now);
            failed |= out.iter().any(|o| matches!(o, Outcome::Failed { .. }));
            now += 3;
        }
        assert!(failed);
        let n = f.set_calls.borrow().len();
        assert!(n <= RETRY_BOUND, "{n} calls");
        // Once failed it stays quiet.
        let before = f.set_calls.borrow().len();
        for _ in 0..20 {
            e.tick(&rules, &f, now);
            now += 3;
        }
        assert_eq!(f.set_calls.borrow().len(), before);
        // "Try again" starts over.
        e.retry("Discord.exe");
        e.tick(&rules, &f, now);
        assert_eq!(f.set_calls.borrow().len(), before + 1);
    }
    const RETRY_BOUND: usize = 25;

    #[test]
    fn an_unplugged_output_is_not_an_error_and_applies_when_back() {
        let f = users_pc();
        f.devices.borrow_mut().remove("AUX");
        let mut e = Engine::default();
        let rules = [rule("Discord.exe", "AUX", "AUX")];
        assert!(e.tick(&rules, &f, 0).is_empty());
        assert!(f.set_calls.borrow().is_empty());
        f.devices.borrow_mut().insert("AUX".into());
        assert!(matches!(e.tick(&rules, &f, 3).as_slice(), [Outcome::Sent { pid: 300, .. }]));
    }

    #[test]
    fn a_paused_app_is_left_alone_until_resumed() {
        let f = users_pc();
        let mut e = Engine::default();
        let rules = [rule("Discord.exe", "AUX", "AUX")];
        e.pause("discord.exe");
        e.tick(&rules, &f, 0);
        assert!(f.set_calls.borrow().is_empty());
        e.resume("Discord.exe");
        e.tick(&rules, &f, 3);
        assert_eq!(f.set_calls.borrow().len(), 1);
    }

    #[test]
    fn a_hundred_processes_cost_one_session_listing() {
        struct Counting(Fake, std::cell::Cell<u32>);
        impl AudioLayer for Counting {
            fn processes(&self) -> Vec<(u32, String)> {
                self.0.processes()
            }
            fn render_session_pids(&self) -> HashSet<u32> {
                self.1.set(self.1.get() + 1);
                self.0.render_session_pids()
            }
            fn connected_outputs(&self) -> HashSet<String> {
                self.0.connected_outputs()
            }
            fn get_output(&self, pid: u32) -> Result<Option<String>, String> {
                self.0.get_output(pid)
            }
            fn set_output(&self, pid: u32, id: &str) -> Result<(), String> {
                self.0.set_output(pid, id)
            }
        }
        let f = Fake::default();
        *f.procs.borrow_mut() = (1..=100).map(|p| (p, "Widgets.exe".to_string())).collect();
        *f.devices.borrow_mut() = ["VB1".to_string()].into();
        let c = Counting(f, Default::default());
        let mut e = Engine::default();
        e.tick(&[rule("Widgets.exe", "VB1", "VB1")], &c, 0);
        assert_eq!(c.1.get(), 1);
        // Nothing ruled: no listing at all.
        let c2 = Counting(Fake::default(), Default::default());
        *c2.0.procs.borrow_mut() = vec![(1, "a.exe".into())];
        Engine::default().tick(&[rule("Widgets.exe", "VB1", "VB1")], &c2, 0);
        assert_eq!(c2.1.get(), 0);
    }

    #[test]
    fn backoff_grows_and_is_capped() {
        let v: Vec<u64> = (1..=7).map(backoff_s).collect();
        assert_eq!(v, vec![3, 6, 12, 24, 30, 30, 30]);
    }
}
