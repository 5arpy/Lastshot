//! How much memory the instant replay may hold (Batch R3).
//!
//! The replay lives in normal memory. It used to be allowed half the PC's
//! RAM (12 GB on a 24 GB PC), so a long buffer at a high bitrate could push
//! a PC with a game to the edge. Now:
//! - **The ceiling** is a share of the PC's memory: a quarter by default
//!   (6 GB on 24 GB), or what the user typed (at most three quarters).
//! - **The floor of free memory** is kept whatever the ceiling says: an
//!   eighth of the RAM, between 1 and 3 GB (3 GB on 24 GB). The engine
//!   checks it every 2 s while it runs; when free memory drops below it the
//!   replay gives back what is missing, oldest part first, and grows again
//!   only into what is free above it.
//! - **The replay never shrinks below 30 s** (or its own length when that is
//!   shorter): the most common save. Past that, the resource guard's own
//!   steps (frame rate, bitrate, pause) take over.
//!
//! Pure functions; the numbers are tested below.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// Share of the PC's memory the replay may use by default, in percent.
pub const AUTO_SHARE_PCT: u64 = 25;
/// A typed limit may go up to this share of the PC's memory, in percent.
pub const MAX_SHARE_PCT: u64 = 75;
/// The replay is never squeezed below this many seconds.
pub const MIN_SECONDS: u32 = 30;

/// The user's limit in MB (0 = automatic). Set from the settings.
static LIMIT_MB: AtomicU32 = AtomicU32::new(0);

pub fn set_limit_mb(mb: u32) {
    LIMIT_MB.store(mb, Ordering::Relaxed);
}

/// Whether the replay may give back its oldest part when memory is short: the
/// user's "Shorter replay on low battery or low memory" switch (2026-12-07: it
/// was off and the replay still dropped to 30 s while a game used the RAM).
/// Off: the replay keeps its full length and Windows uses the page file.
static SHORTEN: AtomicBool = AtomicBool::new(false);

pub fn set_shorten(on: bool) {
    SHORTEN.store(on, Ordering::Relaxed);
}

pub fn shorten() -> bool {
    SHORTEN.load(Ordering::Relaxed)
}

pub fn limit_mb() -> u32 {
    LIMIT_MB.load(Ordering::Relaxed)
}

/// Most memory the replay may hold on a PC with `total` bytes of RAM.
/// `total == 0` (unknown) gives 1.5 GB.
pub fn ceiling(total: u64, limit_mb: u32) -> u64 {
    if total == 0 {
        return 1536 * MIB;
    }
    let c = if limit_mb == 0 {
        total * AUTO_SHARE_PCT / 100
    } else {
        (limit_mb as u64 * MIB).min(total * MAX_SHARE_PCT / 100)
    };
    // Never below 256 MB (a 4 GB PC still gets a usable replay).
    c.max(256 * MIB)
}

/// Memory that is kept free while the replay runs: an eighth of the RAM,
/// between 1 and 3 GB.
pub fn free_floor(total: u64) -> u64 {
    if total == 0 {
        return GIB;
    }
    (total / 8).clamp(GIB, 3 * GIB)
}

/// Bytes the replay needs for `seconds` at `bitrate_kbps` (with the same
/// head room the ring's own cap uses).
pub fn bytes_for(seconds: u32, bitrate_kbps: u32) -> u64 {
    (seconds as u64 * bitrate_kbps as u64 * 1000 / 8) * 8 / 5
}

/// The least the replay is squeezed to: 30 s (or its own length), at least
/// 24 MB.
pub fn min_bytes(buffer_seconds: u32, bitrate_kbps: u32) -> u64 {
    bytes_for(buffer_seconds.min(MIN_SECONDS), bitrate_kbps).max(24 * MIB)
}

/// The cap the replay gets now: it may grow into what is free above the
/// floor and gives back what is missing below it, but never goes below
/// `min` nor above `ceiling`.
pub fn live_cap(ceiling: u64, ring_bytes: u64, avail: u64, floor: u64, min: u64) -> u64 {
    let want = (ring_bytes as i128 + avail as i128 - floor as i128).max(0) as u64;
    want.clamp(min.min(ceiling), ceiling)
}

/// One reading of the PC's memory for [`Squeeze::step`].
#[derive(Debug, Clone, Copy)]
pub struct Reading {
    pub total: u64,
    pub avail: u64,
    /// Lastshot's own physical memory (its working set): the ring plus the
    /// rest of the app, plus what the heap kept after a trim.
    pub own: u64,
    /// What the ring holds.
    pub ring: u64,
}

/// What [`Squeeze::step`] decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    /// The ring's cap now (None: its ceiling).
    pub cap: Option<u64>,
    /// Memory is almost full even with the ring at its least: pause it.
    pub pause: bool,
}

/// The replay's share of memory while the PC runs short (R3 round 2).
///
/// It measures what others use (`total - avail - own`) instead of reading
/// free memory alone. A trim the heap does not hand back to Windows leaves
/// free memory where it was; read naively that looks like new pressure and
/// the ring shrank every 2 s down to 30 s. Here the rest of the app is
/// fixed when the squeeze starts, so a trim changes nothing it measures,
/// and the ring stops shrinking once it is under its budget. Only more
/// memory taken by others lowers the budget again.
///
/// The RAM rule beats the 30 s minimum: when holding even that would put
/// the PC past 90 % used, the replay is paused and may hold less (it goes
/// on once the PC is back under 85 %).
#[derive(Debug, Clone, Default)]
pub struct Squeeze {
    /// The app apart from the ring, when the squeeze started.
    rest: Option<u64>,
    paused: bool,
}

/// Past this share of the RAM used the replay is paused rather than kept
/// at its 30 s minimum, in percent ...
pub const PAUSE_USED_PCT: u64 = 90;
/// ... and it goes on again under this.
pub const RESUME_USED_PCT: u64 = 85;

impl Squeeze {
    pub fn step(&mut self, r: Reading, ceiling: u64, min: u64) -> Decision {
        let floor = free_floor(r.total);
        let others = r.total.saturating_sub(r.avail).saturating_sub(r.own);
        let rest_now = r.own.saturating_sub(r.ring);
        // While squeezed, the rest of the app is the smaller of the two: a
        // trim the heap kept counts as ours, not as new pressure.
        let rest = match self.rest {
            Some(x) => x.min(rest_now),
            None => rest_now,
        };
        let room = r.total.saturating_sub(floor).saturating_sub(others).saturating_sub(rest);
        let least = min.min(ceiling);
        let mut cap = room.clamp(least, ceiling);
        // The 90 % rule: what the ring may hold so the PC stays at 90 %.
        let hard = (r.total * PAUSE_USED_PCT / 100).saturating_sub(others).saturating_sub(rest);
        let easy = (r.total * RESUME_USED_PCT / 100).saturating_sub(others).saturating_sub(rest);
        if !self.paused && hard < least {
            self.paused = true;
        } else if self.paused && easy >= least {
            self.paused = false;
        }
        if self.paused {
            cap = cap.min(hard);
        }
        let squeezed = cap < ceiling;
        self.rest = squeezed.then_some(rest);
        Decision { cap: squeezed.then_some(cap), pause: self.paused }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PC: u64 = 24 * GIB;

    #[test]
    fn the_ceiling_is_a_quarter_of_the_ram_by_default() {
        assert_eq!(ceiling(PC, 0), 6 * GIB);
        assert_eq!(ceiling(16 * GIB, 0), 4 * GIB);
        assert_eq!(ceiling(4 * GIB, 0), GIB);
        // Unknown RAM: the old safe value.
        assert_eq!(ceiling(0, 0), 1536 * MIB);
    }

    #[test]
    fn a_typed_limit_is_kept_up_to_three_quarters() {
        assert_eq!(ceiling(PC, 2048), 2 * GIB);
        assert_eq!(ceiling(PC, 100_000), 18 * GIB);
        assert_eq!(ceiling(PC, 10), 256 * MIB, "never below 256 MB");
    }

    #[test]
    fn the_free_floor_is_an_eighth_between_1_and_3_gb() {
        assert_eq!(free_floor(PC), 3 * GIB);
        assert_eq!(free_floor(16 * GIB), 2 * GIB);
        assert_eq!(free_floor(4 * GIB), GIB);
        assert_eq!(free_floor(64 * GIB), 3 * GIB);
    }

    #[test]
    fn the_ram_rule_holds_for_an_hour_at_150_mbit_on_24_gb() {
        // The QUEUE's done-when: 60 min at 150 Mbit/s asks for about 105 GB.
        let asked = bytes_for(3600, 150_000);
        assert!(asked > 100 * GIB);
        let cap = ceiling(PC, 0);
        assert_eq!(cap, 6 * GIB);
        // A game takes 14 GB, Windows and apps 3 GB: 7 GB would be free with
        // no replay. The replay grows only to what keeps 3 GB free.
        let avail_without_replay = 7 * GIB;
        let mut ring = 0u64;
        for _ in 0..200 {
            let avail = avail_without_replay - ring;
            let c = live_cap(cap, ring, avail, free_floor(PC), min_bytes(3600, 150_000));
            // The ring fills up to its cap between two checks.
            ring = c;
        }
        assert_eq!(ring, 4 * GIB);
        let used = PC - (avail_without_replay - ring);
        assert!(used as f64 / PC as f64 <= 0.875 + 1e-9, "at most 87.5 % used ({used})");
    }

    #[test]
    fn it_gives_memory_back_oldest_first_when_a_game_needs_it() {
        let floor = free_floor(PC);
        let min = min_bytes(600, 50_000);
        // 5 GB held, only 1 GB free: give back 2 GB.
        assert_eq!(live_cap(6 * GIB, 5 * GIB, GIB, floor, min), 3 * GIB);
        // Free memory above the floor: it may grow, up to the ceiling.
        assert_eq!(live_cap(6 * GIB, 3 * GIB, 4 * GIB, floor, min), 4 * GIB);
        assert_eq!(live_cap(6 * GIB, 3 * GIB, 20 * GIB, floor, min), 6 * GIB);
    }

    #[test]
    fn it_never_goes_below_30_seconds() {
        let min = min_bytes(600, 50_000);
        assert_eq!(min, bytes_for(30, 50_000));
        assert_eq!(live_cap(6 * GIB, 2 * GIB, 0, free_floor(PC), min), min);
        // A short buffer: its own length is the least.
        assert_eq!(min_bytes(10, 50_000), bytes_for(10, 50_000).max(24 * MIB));
        // And a tiny ceiling wins over the minimum.
        assert_eq!(live_cap(10 * MIB, 0, 0, GIB, 50 * MIB), 10 * MIB);
    }

    fn reading(total: u64, others: u64, rest: u64, ring: u64, kept: u64) -> Reading {
        // `kept`: freed by a trim but still in the heap (counted as ours).
        let own = rest + ring + kept;
        Reading { total, avail: total - others - own, own, ring }
    }

    #[test]
    fn a_trim_the_heap_keeps_does_not_shrink_the_ring_again_and_again() {
        let mut s = Squeeze::default();
        let min = 600 * MIB;
        // 24 GB: others take 17 GB, the app 1 GB, the ring 4 GB: 2 GB free,
        // under the 3 GB floor. The ring may hold 3 GB.
        let d = s.step(reading(PC, 17 * GIB, GIB, 4 * GIB, 0), 6 * GIB, min);
        assert_eq!(d, Decision { cap: Some(3 * GIB), pause: false });
        // The ring gave 1 GB back but the heap kept it: free memory did not
        // move. Read naively that was "still short" every 2 s, down to 30 s.
        let mut ring = 3 * GIB;
        for _ in 0..20 {
            let d = s.step(reading(PC, 17 * GIB, GIB, ring, 4 * GIB - ring), 6 * GIB, min);
            assert_eq!(d.cap, Some(3 * GIB), "it stops once the ring is under its budget");
            ring = d.cap.unwrap();
        }
        // A game takes 1 GB more: the budget goes down by that, once.
        let d = s.step(reading(PC, 18 * GIB, GIB, ring, GIB), 6 * GIB, min);
        assert_eq!(d.cap, Some(2 * GIB));
        // The game closes and the heap gave the memory back: full ceiling.
        let d = s.step(reading(PC, 12 * GIB, GIB, 2 * GIB, 0), 6 * GIB, min);
        assert_eq!(d, Decision { cap: None, pause: false });
    }

    #[test]
    fn past_90_percent_the_replay_pauses_instead_of_keeping_30_seconds() {
        let total = 4 * GIB;
        let min = 300 * MIB;
        let mut s = Squeeze::default();
        // Others 3000 MB, the app 200 MB: 30 s still fits under 90 %.
        let d = s.step(reading(total, 3000 * MIB, 200 * MIB, 400 * MIB, 0), GIB, min);
        assert!(!d.pause);
        assert_eq!(d.cap, Some(min), "the floor says less, but 30 s are kept");
        // Others 3300 MB: 30 s would pass 90 %: paused, and it holds less.
        let d = s.step(reading(total, 3300 * MIB, 200 * MIB, 300 * MIB, 0), GIB, min);
        assert!(d.pause);
        let hard = total * 90 / 100 - 3300 * MIB - 200 * MIB;
        assert_eq!(d.cap, Some(hard));
        // Back to 3000 MB: still above 85 % with 30 s, so it stays paused ...
        assert!(s.step(reading(total, 3000 * MIB, 200 * MIB, hard, 0), GIB, min).pause);
        // ... and goes on under it.
        assert!(!s.step(reading(total, 2800 * MIB, 200 * MIB, hard, 0), GIB, min).pause);
    }
}
