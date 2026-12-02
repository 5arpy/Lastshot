//! Keeps the guard calm: one question per app and output pair, only after the
//! situation has settled, never again once answered, and no fighting.
//!
//! Pure bookkeeping over a clock given in ms, so every rule here is tested
//! without Windows: a flicker never asks, an answer stays an answer, and an
//! app that keeps flipping between two outputs ends in ONE explanation
//! instead of a loop of questions.

use std::collections::{HashMap, HashSet, VecDeque};

/// The app (lower case), playback or recording, and the two outputs involved.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Pair {
    pub exe: String,
    pub render: bool,
    pub mine: String,
    pub now: String,
}

impl Pair {
    pub fn new(exe: &str, render: bool, mine: &str, now: &str) -> Self {
        Pair { exe: exe.to_lowercase(), render, mine: mine.to_string(), now: now.to_string() }
    }

    fn app(&self) -> (String, bool) {
        (self.exe.clone(), self.render)
    }
}

/// What to do with a situation seen at this moment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Not settled yet (it may be a flicker): do nothing.
    Wait,
    /// Settled: act (ask, or move back by policy).
    Act,
    /// The user already answered this exact situation, or it is explained.
    Quiet,
    /// It keeps flipping: explain once, stop fighting.
    Conflict,
}

/// An app that flips more than `FLIPS` times within `WINDOW_MS` is fighting.
pub const FLIPS: usize = 3;
pub const WINDOW_MS: u64 = 60_000;
/// A situation must hold this long before it is acted on.
pub const SETTLE_MS: u64 = 2_500;
/// An answer is forgotten only after the situation has been gone this long.
pub const FORGET_MS: u64 = 30_000;

#[derive(Default)]
pub struct Calm {
    first_seen: HashMap<Pair, u64>,
    answered: HashMap<Pair, u64>,
    /// When an app's situation last went away (for counting flips).
    cleared_at: HashMap<(String, bool), u64>,
    flips: HashMap<(String, bool), VecDeque<u64>>,
    explained: HashSet<(String, bool)>,
    /// Apps whose conflict the user settled (until their processes end).
    settled: HashSet<(String, bool)>,
}

impl Calm {
    /// The situation `p` is there now.
    pub fn observe(&mut self, now: u64, p: &Pair) -> Verdict {
        let app = p.app();
        if self.settled.contains(&app) {
            return Verdict::Quiet;
        }
        if !self.first_seen.contains_key(p) {
            // Appearing again soon after it went away is a flip.
            if self.cleared_at.get(&app).is_some_and(|t| now.saturating_sub(*t) <= WINDOW_MS) {
                let f = self.flips.entry(app.clone()).or_default();
                f.push_back(now);
                while f.front().is_some_and(|t| now.saturating_sub(*t) > WINDOW_MS) {
                    f.pop_front();
                }
            }
            self.first_seen.insert(p.clone(), now);
        }
        if self.flips.get(&app).is_some_and(|f| f.len() > FLIPS) {
            return if self.explained.insert(app) { Verdict::Conflict } else { Verdict::Quiet };
        }
        if self.explained.contains(&app) {
            return Verdict::Quiet;
        }
        if self.answered.contains_key(p) {
            self.answered.insert(p.clone(), now);
            return Verdict::Quiet;
        }
        if now.saturating_sub(self.first_seen[p]) >= SETTLE_MS {
            Verdict::Act
        } else {
            Verdict::Wait
        }
    }

    /// Everything that is misrouted right now. Situations not in it are gone.
    pub fn sweep(&mut self, now: u64, present: &HashSet<Pair>) {
        let gone: Vec<Pair> = self.first_seen.keys().filter(|p| !present.contains(*p)).cloned().collect();
        for p in gone {
            self.first_seen.remove(&p);
            self.cleared_at.insert(p.app(), now);
        }
        self.answered.retain(|p, last| present.contains(p) || now.saturating_sub(*last) < FORGET_MS);
        let apps: HashSet<(String, bool)> = present.iter().map(Pair::app).collect();
        // Quiet for a while and no longer flipping: forget the explanation too.
        self.flips.retain(|a, f| {
            while f.front().is_some_and(|t| now.saturating_sub(*t) > WINDOW_MS) {
                f.pop_front();
            }
            !f.is_empty() || apps.contains(a)
        });
    }

    /// The user answered this situation.
    pub fn answered(&mut self, now: u64, p: &Pair) {
        self.answered.insert(p.clone(), now);
    }

    /// The user settled a conflict: stop watching this app until it is gone.
    pub fn settle(&mut self, exe: &str, render: bool) {
        let app = (exe.to_lowercase(), render);
        self.settled.insert(app.clone());
        self.flips.remove(&app);
    }

    /// The app has no running process any more, or its rule changed.
    pub fn forget_app(&mut self, exe: &str) {
        let e = exe.to_lowercase();
        self.first_seen.retain(|p, _| p.exe != e);
        self.answered.retain(|p, _| p.exe != e);
        self.cleared_at.retain(|a, _| a.0 != e);
        self.flips.retain(|a, _| a.0 != e);
        self.explained.retain(|a| a.0 != e);
        self.settled.retain(|a| a.0 != e);
    }

    pub fn is_settled(&self, exe: &str, render: bool) -> bool {
        self.settled.contains(&(exe.to_lowercase(), render))
    }

    /// Apps the calm keeps any state for (to drop the dead ones).
    pub fn apps(&self) -> HashSet<String> {
        let mut s: HashSet<String> = self.first_seen.keys().map(|p| p.exe.clone()).collect();
        s.extend(self.answered.keys().map(|p| p.exe.clone()));
        s.extend(self.settled.iter().map(|a| a.0.clone()));
        s.extend(self.explained.iter().map(|a| a.0.clone()));
        s.extend(self.flips.keys().map(|a| a.0.clone()));
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(now: &str) -> Pair {
        Pair::new("Widgets.exe", true, "VB1", now)
    }
    fn one(p: &Pair) -> HashSet<Pair> {
        [p.clone()].into()
    }

    #[test]
    fn it_waits_for_the_situation_to_settle() {
        let mut c = Calm::default();
        let p = pair("VB3");
        assert_eq!(c.observe(0, &p), Verdict::Wait);
        assert_eq!(c.observe(1_000, &p), Verdict::Wait);
        assert_eq!(c.observe(3_000, &p), Verdict::Act);
    }

    #[test]
    fn a_flicker_never_acts() {
        let mut c = Calm::default();
        let p = pair("VB3");
        for t in (0..30_000).step_by(1_000) {
            // Present for one second, gone the next.
            if (t / 1_000) % 2 == 0 {
                assert_ne!(c.observe(t, &p), Verdict::Act, "at {t}");
            } else {
                c.sweep(t, &HashSet::new());
            }
            if t >= 8_000 {
                break;
            }
        }
    }

    #[test]
    fn an_answer_is_final_until_the_pair_really_changes() {
        let mut c = Calm::default();
        let p = pair("VB3");
        c.observe(0, &p);
        assert_eq!(c.observe(3_000, &p), Verdict::Act);
        c.answered(3_000, &p);
        for t in (4_000..120_000).step_by(3_000) {
            assert_eq!(c.observe(t, &p), Verdict::Quiet, "asked again at {t}");
        }
        // A different output is news.
        let q = Pair::new("Widgets.exe", true, "VB1", "AUX");
        c.observe(125_000, &q);
        assert_eq!(c.observe(128_000, &q), Verdict::Act);
    }

    #[test]
    fn a_brief_gap_keeps_the_answer() {
        let mut c = Calm::default();
        let p = pair("VB3");
        c.observe(0, &p);
        c.answered(1_000, &p);
        c.sweep(5_000, &HashSet::new());
        assert_eq!(c.observe(6_000, &p), Verdict::Quiet);
        c.sweep(10_000, &HashSet::new());
        c.sweep(60_000, &HashSet::new());
        assert_eq!(c.observe(61_000, &p), Verdict::Wait, "after FORGET_MS it is a new situation");
    }

    #[test]
    fn flipping_ends_in_one_explanation() {
        let mut c = Calm::default();
        let a = pair("VB3");
        let mut verdicts = Vec::new();
        // The rule moves it to VB1 (situation gone), the app moves itself back (situation again), every 3 s.
        for i in 0..12u64 {
            let t = i * 3_000;
            verdicts.push(c.observe(t, &a));
            c.sweep(t + 1_500, &HashSet::new());
        }
        let conflicts = verdicts.iter().filter(|v| **v == Verdict::Conflict).count();
        assert_eq!(conflicts, 1, "{verdicts:?}");
        assert!(!verdicts.contains(&Verdict::Act), "never asked while flipping: {verdicts:?}");
        // After the explanation: quiet.
        assert_eq!(c.observe(100_000, &a), Verdict::Quiet);
    }

    #[test]
    fn a_settled_conflict_stays_settled_until_the_app_ends() {
        let mut c = Calm::default();
        let a = pair("VB3");
        for i in 0..12u64 {
            c.observe(i * 3_000, &a);
            c.sweep(i * 3_000 + 1_500, &HashSet::new());
        }
        c.settle("widgets.exe", true);
        for i in 0..30u64 {
            assert_eq!(c.observe(60_000 + i * 3_000, &a), Verdict::Quiet);
        }
        assert!(c.is_settled("Widgets.exe", true));
        c.forget_app("Widgets.exe");
        assert!(!c.is_settled("Widgets.exe", true));
        assert_eq!(c.observe(500_000, &a), Verdict::Wait);
    }

    #[test]
    fn four_processes_of_one_app_are_one_situation() {
        // The user's case: four WebView2 processes of one app on VB3 while the rule says VB1.
        let mut c = Calm::default();
        let p = pair("VB3");
        let mut acts = 0;
        for t in [0, 3_000, 6_000] {
            for _pid in 0..4 {
                if c.observe(t, &p) == Verdict::Act {
                    acts += 1;
                }
            }
            c.sweep(t, &one(&p));
        }
        // Act at 3 s and 6 s for every pid is fine: the question merges them (one id); never a Conflict.
        assert_eq!(acts, 8);
        assert!(!c.is_settled("widgets.exe", true));
    }

    #[test]
    fn one_app_flipping_does_not_quiet_another() {
        let mut c = Calm::default();
        let a = pair("VB3");
        let b = Pair::new("Discord.exe", true, "AUX", "VB1");
        for i in 0..12u64 {
            c.observe(i * 3_000, &a);
            c.sweep(i * 3_000 + 1_500, &one(&b));
        }
        c.observe(40_000, &b);
        assert_eq!(c.observe(44_000, &b), Verdict::Act);
    }
}
