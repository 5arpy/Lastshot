//! Knows when the PC slept (or hibernated) while the replay ran.
//!
//! Windows keeps two clocks since boot: one that counts sleep
//! (`GetTickCount64`) and one that does not (`QueryUnbiasedInterruptTime`).
//! Their difference is the total time asleep, so a capture loop that reads it
//! now and then sees each sleep exactly, without a window message or a power
//! registration. After a sleep the replay's earlier part goes, as after any
//! pause (`SharedState::take_gap`): a save never spans the sleep with a
//! frozen picture or a jump in time, and the clip after waking starts on a
//! fresh key frame.

/// Sleeps shorter than this are not worth a cut (a display blink, a modern
/// standby tick that kept the PC awake in all but name).
pub const MIN_SLEEP_MS: u64 = 2_000;

/// Total milliseconds asleep since boot.
#[cfg(windows)]
pub fn asleep_ms() -> u64 {
    use windows::Win32::System::SystemInformation::GetTickCount64;
    // Declared here rather than through the crate's WindowsProgramming
    // feature (a whole feature for one kernel32 call).
    #[link(name = "kernel32")]
    extern "system" {
        fn QueryUnbiasedInterruptTime(unbiased: *mut u64) -> i32;
    }
    let mut unbiased = 0u64;
    unsafe {
        if QueryUnbiasedInterruptTime(&mut unbiased) == 0 {
            return 0;
        }
        GetTickCount64().saturating_sub(unbiased / 10_000)
    }
}

#[cfg(not(windows))]
pub fn asleep_ms() -> u64 {
    0
}

/// The asleep time that is new since `before`, when it is a real sleep.
pub fn slept(before: u64, now: u64) -> Option<u64> {
    let d = now.saturating_sub(before);
    (d >= MIN_SLEEP_MS).then_some(d)
}

/// One per capture loop: `check` answers how long the PC slept since the
/// last call (read at most twice a second; both clocks are cheap reads).
pub struct SleepWatch {
    seen: u64,
    last_read: std::time::Instant,
}

impl SleepWatch {
    pub fn new() -> Self {
        Self { seen: asleep_ms(), last_read: std::time::Instant::now() }
    }

    pub fn check(&mut self) -> Option<u64> {
        if self.last_read.elapsed() < std::time::Duration::from_millis(500) {
            return None;
        }
        self.last_read = std::time::Instant::now();
        let now = asleep_ms();
        let r = slept(self.seen, now);
        // Small drifts between the two clocks add up; only a real sleep moves
        // the mark, so the next one is measured from where it ended.
        if r.is_some() || now < self.seen {
            self.seen = now;
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_real_sleep_counts() {
        assert_eq!(slept(1_000, 1_500), None, "clock drift");
        assert_eq!(slept(1_000, 61_000), Some(60_000));
        assert_eq!(slept(5_000, 4_000), None, "never negative");
    }

    #[test]
    fn the_clocks_agree_on_an_awake_pc() {
        // The test runs awake: no sleep between two reads.
        let a = asleep_ms();
        let b = asleep_ms();
        assert!(slept(a, b).is_none());
        let mut w = SleepWatch::new();
        assert!(w.check().is_none());
    }
}
