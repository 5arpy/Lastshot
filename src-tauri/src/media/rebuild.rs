//! How the recorder recovers without fighting the game (Batch R2).
//!
//! A game in exclusive full screen takes the display away from desktop
//! duplication again and again (every mode switch, the hub over the game, a
//! loading screen). The old capture loop answered every loss the same way:
//! a new graphics device, a new video processor and a new encoder, at once.
//! In the user's log (2026-11-28, 18 minutes of an exclusive game) that was
//! about 15 losses and a dozen refused NVIDIA encoder opens, each one a
//! stall the game paid for, and the replay restarted when the CPU encoder
//! took over.
//!
//! Three pieces fix that, all pure and tested here with made-up clocks:
//! - [`Cause`] names every reason the capture is set up again, and
//!   [`COUNTERS`] counts each one (full rebuilds and cheap in-place repairs
//!   apart), plus encoder opens. The log gets a summary line and Settings >
//!   Recorder health shows them, so a session can be measured (handoff M-3).
//! - [`Backoff`] is the one waiting rule for every retry: the first retry
//!   of a streak goes at once, then the wait doubles up to a cap, and a
//!   minute of good frames ends the streak. A full rebuild waits 1 s to
//!   30 s; a cheap in-place repair (a new duplication on the same device)
//!   waits 250 ms to 4 s.
//! - [`EncoderMemory`] remembers an encoder that failed to open (or opened
//!   and took no frames), with the reason and when to try it again, so a
//!   rebuild never opens it again while it keeps failing. It is tried again
//!   later, sooner when no game is in front.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

/// Why the capture was set up again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    /// The graphics driver reset or the card went away (a TDR).
    DeviceRemoved,
    /// Desktop duplication was lost (DXGI_ERROR_ACCESS_LOST, which Windows
    /// words "The keyed mutex was abandoned"): a mode switch, a game taking
    /// or leaving exclusive full screen, the secure screen.
    AccessLost,
    /// Desktop duplication kept failing on every frame.
    DupErrors,
    /// Setting the capture up failed (device, window, video processor,
    /// encoder): the retry waits.
    SetupFailed,
    /// The screen's picture changed size, or the monitor went away.
    ScreenChanged,
    /// The encoder opened but took no frames.
    EncoderRefused,
    /// The capture method changed (duplication works again).
    MethodSwitch,
    /// A better encoder is free again (after a fallback).
    EncoderBack,
    /// Asked for (the device-loss test command).
    Requested,
}

pub const CAUSES: usize = 9;

impl Cause {
    pub const ALL: [Cause; CAUSES] = [
        Cause::DeviceRemoved,
        Cause::AccessLost,
        Cause::DupErrors,
        Cause::SetupFailed,
        Cause::ScreenChanged,
        Cause::EncoderRefused,
        Cause::MethodSwitch,
        Cause::EncoderBack,
        Cause::Requested,
    ];

    fn idx(self) -> usize {
        self as usize
    }

    /// Short name for the log and the health view.
    pub fn key(self) -> &'static str {
        match self {
            Cause::DeviceRemoved => "driver reset",
            Cause::AccessLost => "duplication lost",
            Cause::DupErrors => "duplication errors",
            Cause::SetupFailed => "set-up failed",
            Cause::ScreenChanged => "screen changed",
            Cause::EncoderRefused => "encoder took no frames",
            Cause::MethodSwitch => "method switch",
            Cause::EncoderBack => "encoder back",
            Cause::Requested => "requested",
        }
    }
}

// ------------------------------------------------------------ counters

const Z32: AtomicU32 = AtomicU32::new(0);

/// What the recorder did since Lastshot started (never reset while it
/// runs, so a long session can be read in one go).
pub struct Counters {
    full: [AtomicU32; CAUSES],
    in_place: [AtomicU32; CAUSES],
    pub encoder_opens: AtomicU32,
    pub encoder_open_failures: AtomicU32,
    /// Encoders not opened because they failed shortly before.
    pub encoder_skips: AtomicU32,
    /// Driver resets seen (one per reset, however many retries follow).
    pub driver_resets: AtomicU32,
    /// Time spent waiting between retries, in ms.
    pub waited_ms: AtomicU64,
    /// Time without a picture because the screen could not be read, in ms.
    pub no_picture_ms: AtomicU64,
}

pub static COUNTERS: Counters = Counters::new();

impl Counters {
    pub const fn new() -> Self {
        Counters {
            full: [Z32; CAUSES],
            in_place: [Z32; CAUSES],
            encoder_opens: AtomicU32::new(0),
            encoder_open_failures: AtomicU32::new(0),
            encoder_skips: AtomicU32::new(0),
            driver_resets: AtomicU32::new(0),
            waited_ms: AtomicU64::new(0),
            no_picture_ms: AtomicU64::new(0),
        }
    }

    /// The whole capture was set up again (device, encoder and all).
    pub fn full(&self, c: Cause) {
        self.full[c.idx()].fetch_add(1, Ordering::Relaxed);
    }

    /// Repaired in place (a new duplication on the same device): the
    /// encoder and the replay's stream stay.
    pub fn in_place(&self, c: Cause) {
        self.in_place[c.idx()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> CountersView {
        let list = |a: &[AtomicU32; CAUSES]| {
            Cause::ALL
                .iter()
                .filter_map(|c| {
                    let n = a[c.idx()].load(Ordering::Relaxed);
                    (n > 0).then(|| CauseCount { cause: c.key(), count: n })
                })
                .collect::<Vec<_>>()
        };
        CountersView {
            full: list(&self.full),
            in_place: list(&self.in_place),
            full_total: self.full.iter().map(|a| a.load(Ordering::Relaxed)).sum(),
            in_place_total: self.in_place.iter().map(|a| a.load(Ordering::Relaxed)).sum(),
            encoder_opens: self.encoder_opens.load(Ordering::Relaxed),
            encoder_open_failures: self.encoder_open_failures.load(Ordering::Relaxed),
            encoder_skips: self.encoder_skips.load(Ordering::Relaxed),
            driver_resets: self.driver_resets.load(Ordering::Relaxed),
            waited_ms: self.waited_ms.load(Ordering::Relaxed),
            no_picture_ms: self.no_picture_ms.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CauseCount {
    pub cause: &'static str,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CountersView {
    pub full: Vec<CauseCount>,
    pub in_place: Vec<CauseCount>,
    pub full_total: u32,
    pub in_place_total: u32,
    pub encoder_opens: u32,
    pub encoder_open_failures: u32,
    pub encoder_skips: u32,
    pub driver_resets: u32,
    pub waited_ms: u64,
    pub no_picture_ms: u64,
}

impl CountersView {
    /// One log line (the measurement plan greps for "recorder counters").
    pub fn line(&self) -> String {
        let causes = |l: &[CauseCount]| {
            if l.is_empty() {
                String::new()
            } else {
                format!(" ({})", l.iter().map(|c| format!("{} {}", c.cause, c.count)).collect::<Vec<_>>().join(", "))
            }
        };
        format!(
            "recorder counters: full rebuilds {}{}; repaired in place {}{}; encoder opens {} ok, {} failed, {} skipped; driver resets {}; waited {:.1} s; no picture {:.1} s",
            self.full_total,
            causes(&self.full),
            self.in_place_total,
            causes(&self.in_place),
            self.encoder_opens,
            self.encoder_open_failures,
            self.encoder_skips,
            self.driver_resets,
            self.waited_ms as f64 / 1000.0,
            self.no_picture_ms as f64 / 1000.0,
        )
    }
}

// ------------------------------------------------------------ backoff

/// The one waiting rule for every retry (see the module docs).
#[derive(Debug, Clone)]
pub struct Backoff {
    first: Duration,
    base: Duration,
    cap: Duration,
    healthy: Duration,
    streak: u32,
    good_since: Option<Instant>,
    last_good: Option<Instant>,
}

/// Frames that stop for longer than this do not count toward "healthy".
const GOOD_GAP: Duration = Duration::from_secs(2);

impl Backoff {
    pub const fn new(first: Duration, base: Duration, cap: Duration, healthy: Duration) -> Self {
        Backoff { first, base, cap, healthy, streak: 0, good_since: None, last_good: None }
    }

    /// A full rebuild (new device and encoder): at once, then 1 s, 2 s ...
    /// up to 30 s; a minute of good frames ends the streak.
    pub const fn full() -> Self {
        Self::new(Duration::ZERO, Duration::from_secs(1), Duration::from_secs(30), Duration::from_secs(60))
    }

    /// A cheap repair on the same device (a new duplication): at once, then
    /// 250 ms, 500 ms ... up to 4 s.
    pub const fn cheap() -> Self {
        Self::new(Duration::ZERO, Duration::from_millis(250), Duration::from_secs(4), Duration::from_secs(60))
    }

    /// One more failure at `now`: how long to wait before the next try.
    pub fn fail(&mut self, _now: Instant) -> Duration {
        self.good_since = None;
        self.last_good = None;
        let n = self.streak;
        self.streak = self.streak.saturating_add(1);
        if n == 0 {
            return self.first;
        }
        let shift = (n - 1).min(16);
        self.base.saturating_mul(1u32 << shift).min(self.cap)
    }

    /// Good frames at `now`. After `healthy` of them in a row the streak is
    /// over and the next failure is retried at once again.
    pub fn good(&mut self, now: Instant) {
        if self.streak == 0 {
            return;
        }
        if self.last_good.is_some_and(|t| now.saturating_duration_since(t) > GOOD_GAP) {
            self.good_since = None;
        }
        self.last_good = Some(now);
        let since = *self.good_since.get_or_insert(now);
        if now.saturating_duration_since(since) >= self.healthy {
            self.streak = 0;
            self.good_since = None;
        }
    }

    /// Failures in this streak.
    pub fn streak(&self) -> u32 {
        self.streak
    }
}

// ------------------------------------------------------------ encoders

/// How long an encoder that failed is left alone during normal rebuilds,
/// by how often it failed in a row: 2, 5, 15, then 30 minutes.
const RETRY_AFTER: [u64; 4] = [120, 300, 900, 1800];
/// How long until it may be tried again when no game is in front.
const QUIET_RETRY_AFTER: [u64; 4] = [20, 60, 300, 900];

#[derive(Debug, Clone)]
struct Failed {
    key: String,
    reason: String,
    failures: u32,
    at: Instant,
}

impl Failed {
    fn wait(&self, table: &[u64; 4]) -> Duration {
        Duration::from_secs(table[(self.failures.max(1) as usize - 1).min(table.len() - 1)])
    }
}

/// Encoders that failed lately (see the module docs).
#[derive(Debug, Default)]
pub struct EncoderMemory {
    list: Vec<Failed>,
    /// The "software encoder in Game Mode" line was logged (once per run).
    pub said_software: bool,
    /// The fallback notice logged last (logged again only when it changes).
    pub last_notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FailedView {
    pub encoder: String,
    pub reason: String,
    pub failures: u32,
    /// Seconds until a normal rebuild tries it again.
    pub retry_in_s: u64,
    /// Seconds until it is tried again while no game is in front.
    pub quiet_retry_in_s: u64,
}

impl EncoderMemory {
    /// Left out of a normal rebuild at `now`.
    pub fn skip(&self, key: &str, now: Instant) -> bool {
        self.list
            .iter()
            .any(|f| f.key == key && now.saturating_duration_since(f.at) < f.wait(&RETRY_AFTER))
    }

    /// Remembered at all (failed lately, whether or not it is due).
    pub fn knows(&self, key: &str) -> bool {
        self.list.iter().any(|f| f.key == key)
    }

    /// May be tried again now that no game is in front.
    pub fn quiet_retry_due(&self, key: &str, now: Instant) -> bool {
        self.list
            .iter()
            .any(|f| f.key == key && now.saturating_duration_since(f.at) >= f.wait(&QUIET_RETRY_AFTER))
    }

    pub fn failed(&mut self, key: &str, reason: &str, now: Instant) {
        match self.list.iter_mut().find(|f| f.key == key) {
            Some(f) => {
                f.failures = f.failures.saturating_add(1);
                f.at = now;
                f.reason = reason.to_string();
            }
            None => self.list.push(Failed { key: key.to_string(), reason: reason.to_string(), failures: 1, at: now }),
        }
    }

    pub fn worked(&mut self, key: &str) {
        self.list.retain(|f| f.key != key);
    }

    pub fn clear(&mut self) {
        self.list.clear();
        self.said_software = false;
        self.last_notice = None;
    }

    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }

    /// Some encoder may be tried again now that no game is in front (the
    /// cheap check before the capture loop lists the encoders at all).
    pub fn any_quiet_retry_due(&self, now: Instant) -> bool {
        self.list.iter().any(|f| now.saturating_duration_since(f.at) >= f.wait(&QUIET_RETRY_AFTER))
    }

    pub fn view(&self, now: Instant) -> Vec<FailedView> {
        let left = |f: &Failed, t: &[u64; 4]| f.wait(t).saturating_sub(now.saturating_duration_since(f.at)).as_secs();
        self.list
            .iter()
            .map(|f| FailedView {
                encoder: f.key.clone(),
                reason: f.reason.clone(),
                failures: f.failures,
                retry_in_s: left(f, &RETRY_AFTER),
                quiet_retry_in_s: left(f, &QUIET_RETRY_AFTER),
            })
            .collect()
    }
}

// ------------------------------------------------- stale Graphics Capture

/// Graphics Capture that sends nothing (L-09): started again after 10 s,
/// then 20, 40 and every 80 s while it still sends nothing. Only a real
/// frame starts the count over. A restart never does: the round-1 bug was
/// that the restart itself reset the frame clock, so it stayed at 10 s
/// forever. The first frame of a new session does not count either (every
/// session sends the screen once when it starts, still or not).
#[derive(Debug, Clone)]
pub struct StaleRestart {
    interval: Duration,
    last_frame: Instant,
    last_restart: Option<Instant>,
    new_session: bool,
}

pub const STALE_FIRST: Duration = Duration::from_secs(10);
pub const STALE_MAX: Duration = Duration::from_secs(80);

impl StaleRestart {
    pub fn new(now: Instant) -> Self {
        Self { interval: STALE_FIRST, last_frame: now, last_restart: None, new_session: false }
    }

    /// A frame came. The first one of a restarted session only shows it
    /// started; any later one shows the screen moves: the count starts over.
    pub fn frame(&mut self, now: Instant) {
        self.last_frame = now;
        if std::mem::take(&mut self.new_session) {
            return;
        }
        self.interval = STALE_FIRST;
        self.last_restart = None;
    }

    /// The session has sent nothing for its interval: start it again now
    /// ([`restarted`](Self::restarted)) or put it off ([`put_off`](Self::put_off)).
    pub fn due(&self, now: Instant) -> bool {
        let quiet = now.saturating_duration_since(self.last_frame);
        let since_restart = self.last_restart.map_or(Duration::MAX, |t| now.saturating_duration_since(t));
        quiet >= self.interval && since_restart >= self.interval
    }

    /// It was started again: the next try waits twice as long.
    pub fn restarted(&mut self, now: Instant) {
        self.last_restart = Some(now);
        self.interval = (self.interval * 2).min(STALE_MAX);
        self.new_session = true;
    }

    /// Not now (Windows' secure screen): asked again after the interval.
    pub fn put_off(&mut self, now: Instant) {
        self.last_restart = Some(now);
    }

    /// [`due`](Self::due), then restarted or put off: what one capture-loop
    /// tick does. True when the session should start again now.
    pub fn tick(&mut self, now: Instant, blocked: bool) -> bool {
        if !self.due(now) {
            return false;
        }
        if blocked {
            self.put_off(now);
            return false;
        }
        self.restarted(now);
        true
    }

    /// The wait before the next restart (for the log).
    pub fn interval(&self) -> Duration {
        self.interval
    }
}

// ------------------------------------------------------ no picture at all

/// In-place repairs that bring no picture back. Each repair "works"
/// (`DuplicateOutput` succeeds) but no frame follows: a stale output after
/// a monitor was replugged while a game holds the screen. Without a limit
/// it is repaired every 4 s forever with no picture (round-1 review).
#[derive(Debug, Clone, Default)]
pub struct NoPicture {
    since: Option<Instant>,
    repairs: u32,
}

/// Repairs with no frame after them before the whole capture is set up again.
pub const NO_PICTURE_REPAIRS: u32 = 12;
/// Or this long with no picture.
pub const NO_PICTURE_FOR: Duration = Duration::from_secs(60);
/// The user is told after this long with no picture.
pub const NO_PICTURE_SAY_AFTER: Duration = Duration::from_secs(10);

impl NoPicture {
    /// The picture was lost (the duplication went, or keeps failing).
    pub fn lost(&mut self, now: Instant) {
        self.since.get_or_insert(now);
    }

    /// `DuplicateOutput` worked again; a frame has still to follow.
    pub fn repaired(&mut self) {
        if self.since.is_some() {
            self.repairs += 1;
        }
    }

    /// Waiting for a picture since a loss.
    pub fn waiting(&self) -> bool {
        self.since.is_some()
    }

    /// A frame came: how long there was none.
    pub fn frame(&mut self, now: Instant) -> Option<Duration> {
        self.repairs = 0;
        self.since.take().map(|s| now.saturating_duration_since(s))
    }

    /// Windows' secure screen: no picture is expected, so it does not count.
    pub fn hold(&mut self, now: Instant) {
        if self.since.is_some() {
            self.since = Some(now);
            self.repairs = 0;
        }
    }

    /// Repairing in place does not help: set everything up again (also in
    /// an exclusive game).
    pub fn stuck(&self, now: Instant) -> bool {
        self.since
            .is_some_and(|s| self.repairs >= NO_PICTURE_REPAIRS || now.saturating_duration_since(s) >= NO_PICTURE_FOR)
    }

    /// Long enough without a picture to tell the user.
    pub fn say(&self, now: Instant) -> bool {
        self.since.is_some_and(|s| now.saturating_duration_since(s) >= NO_PICTURE_SAY_AFTER)
    }
}

/// What Home shows while the screen gives no picture.
pub const NO_PICTURE_NOTICE: &str = "No picture from the screen right now (a game may be changing its display mode, or a screen was plugged in or out). Lastshot keeps trying and sets the capture up again if it stays.";

/// An encoder's open error in plain words, with the code kept for the log.
pub fn plain_open_error(err: &str) -> String {
    let code = err.rfind("(0x").map(|i| &err[i..]).unwrap_or("");
    let lower = err.to_ascii_lowercase();
    let what = if lower.contains("0xc00d6d76") {
        "the graphics card's encoder refused (it is busy or out of sessions: another recorder, a browser or a call app may hold it)"
    } else if lower.contains("0x887a0005") || lower.contains("0x887a0007") {
        "the graphics driver reset while it opened"
    } else if lower.contains("0x80070005") {
        "access was denied"
    } else if lower.contains("4096 pixels") {
        "H.264 stops at 4096 px wide"
    } else if lower.contains("took no frames") {
        "it opened but took no frames"
    } else {
        "it could not start"
    };
    if code.is_empty() {
        what.to_string()
    } else {
        format!("{what} {code}")
    }
}

// ------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    fn at(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    #[test]
    fn full_rebuilds_go_at_once_then_wait_longer_up_to_30_s() {
        let t0 = Instant::now();
        let mut b = Backoff::full();
        let waits: Vec<u64> = (0..9).map(|i| b.fail(at(t0, i * 10)).as_millis() as u64).collect();
        assert_eq!(waits, vec![0, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
        assert_eq!(b.streak(), 9);
    }

    #[test]
    fn cheap_repairs_wait_less() {
        let t0 = Instant::now();
        let mut b = Backoff::cheap();
        let waits: Vec<u64> = (0..7).map(|i| b.fail(at(t0, i)).as_millis() as u64).collect();
        assert_eq!(waits, vec![0, 250, 500, 1_000, 2_000, 4_000, 4_000]);
    }

    #[test]
    fn a_minute_of_good_frames_ends_the_streak() {
        let t0 = Instant::now();
        let mut b = Backoff::full();
        b.fail(t0);
        b.fail(t0);
        // Frames flow every half second for 59.5 s: still in the streak.
        for i in 0..=119 {
            b.good(at(t0, 1_000 + i * 500));
        }
        assert_eq!(b.streak(), 2);
        b.good(at(t0, 61_000));
        assert_eq!(b.streak(), 0);
        assert_eq!(b.fail(at(t0, 62_000)), Duration::ZERO, "a new streak starts at once");
    }

    #[test]
    fn frames_with_a_gap_do_not_count_as_a_healthy_minute() {
        let t0 = Instant::now();
        let mut b = Backoff::full();
        b.fail(t0);
        b.good(at(t0, 0));
        b.good(at(t0, 1_000));
        // Nothing for 50 s (the game held the screen), then a few frames.
        b.good(at(t0, 51_000));
        b.good(at(t0, 61_000 - 1));
        assert_eq!(b.streak(), 1, "the gap restarted the healthy clock");
        for i in 0..=20 {
            b.good(at(t0, 61_000 + i * 1_000));
        }
        // A steady minute after the gap ends it.
        for i in 0..60 {
            b.good(at(t0, 82_000 + i * 1_000));
        }
        assert_eq!(b.streak(), 0);
    }

    #[test]
    fn a_failure_in_between_restarts_the_healthy_clock() {
        let t0 = Instant::now();
        let mut b = Backoff::full();
        b.fail(t0);
        for i in 0..50 {
            b.good(at(t0, i * 1_000));
        }
        assert_eq!(b.fail(at(t0, 50_000)), Duration::from_secs(1));
        for i in 0..50 {
            b.good(at(t0, 51_000 + i * 1_000));
        }
        assert_eq!(b.streak(), 2);
    }

    #[test]
    fn an_encoder_that_fails_is_skipped_then_tried_again_later() {
        let t0 = Instant::now();
        let mut m = EncoderMemory::default();
        let nv = "NVIDIA H.264 Encoder MFT / H.264";
        assert!(!m.skip(nv, t0));
        m.failed(nv, "busy (0xC00D6D76)", t0);
        assert!(m.skip(nv, at(t0, 1_000)));
        assert!(m.skip(nv, at(t0, 119_000)));
        assert!(!m.skip(nv, at(t0, 120_000)), "due again after 2 minutes");
        // Fails again: 5 minutes now.
        m.failed(nv, "busy", at(t0, 120_000));
        assert!(m.skip(nv, at(t0, 120_000 + 299_000)));
        assert!(!m.skip(nv, at(t0, 120_000 + 300_000)));
        m.worked(nv);
        assert!(!m.knows(nv));
    }

    #[test]
    fn with_no_game_in_front_it_is_tried_sooner_and_less_often_each_time() {
        let t0 = Instant::now();
        let mut m = EncoderMemory::default();
        let k = "AMD / HEVC";
        m.failed(k, "x", t0);
        assert!(!m.quiet_retry_due(k, at(t0, 19_000)));
        assert!(m.quiet_retry_due(k, at(t0, 20_000)));
        m.failed(k, "x", at(t0, 20_000));
        assert!(!m.quiet_retry_due(k, at(t0, 20_000 + 59_000)));
        assert!(m.quiet_retry_due(k, at(t0, 20_000 + 60_000)));
        for _ in 0..10 {
            m.failed(k, "x", at(t0, 100_000));
        }
        // Capped at the last step (15 min quiet, 30 min normal).
        assert!(!m.quiet_retry_due(k, at(t0, 100_000 + 899_000)));
        assert!(m.quiet_retry_due(k, at(t0, 100_000 + 900_000)));
        let v = m.view(at(t0, 100_000));
        assert_eq!(v[0].failures, 12);
        assert_eq!(v[0].retry_in_s, 1800);
    }

    #[test]
    fn open_errors_read_as_sentences() {
        assert_eq!(
            plain_open_error("windows api error: The input type is not supported for D3D device. (0xC00D6D76)"),
            "the graphics card's encoder refused (it is busy or out of sessions: another recorder, a browser or a call app may hold it) (0xC00D6D76)"
        );
        assert_eq!(plain_open_error("opened but took no frames"), "it opened but took no frames");
    }

    #[test]
    fn counters_read_as_one_line() {
        let c = Counters::new();
        c.full(Cause::DeviceRemoved);
        c.in_place(Cause::AccessLost);
        c.in_place(Cause::AccessLost);
        c.encoder_opens.fetch_add(2, Ordering::Relaxed);
        let v = c.snapshot();
        assert_eq!(v.full_total, 1);
        assert_eq!(v.in_place_total, 2);
        let line = v.line();
        assert!(line.contains("full rebuilds 1 (driver reset 1)"), "{line}");
        assert!(line.contains("repaired in place 2 (duplication lost 2)"), "{line}");
        assert!(line.contains("encoder opens 2 ok"), "{line}");
    }

    /// Drives StaleRestart the way the capture loop does: one tick every
    /// 100 ms, and a restarted session sends the screen once (its first
    /// frame) even when nothing moves.
    fn still_screen_restarts(s: &mut StaleRestart, t0: Instant, secs: u64, moving_until: u64) -> Vec<u64> {
        let mut out = Vec::new();
        let mut first_frame_due = false;
        for ms in (0..secs * 1000).step_by(100) {
            let now = t0 + Duration::from_millis(ms);
            if first_frame_due || ms < moving_until * 1000 {
                s.frame(now);
                first_frame_due = false;
            }
            if s.due(now) {
                s.restarted(now);
                out.push(ms / 1000);
                first_frame_due = true;
            }
        }
        out
    }

    #[test]
    fn a_still_screen_is_restarted_less_often_each_time_and_its_first_frame_does_not_reset_it() {
        // The round-1 bug: the restart (and the session's first frame) reset
        // the clock, so it restarted every 10 s forever.
        let t0 = Instant::now();
        let mut s = StaleRestart::new(t0);
        assert_eq!(still_screen_restarts(&mut s, t0, 400, 0), vec![10, 30, 70, 150, 230, 310, 390]);
        // A screen that moves (a second frame after a restart) starts over.
        let mut s = StaleRestart::new(t0);
        let r = still_screen_restarts(&mut s, t0, 200, 100);
        assert_eq!(r, vec![109, 130, 170], "10 s after the last real frame (99.9 s), then 20, then 40");
    }

    #[test]
    fn the_secure_screen_puts_a_restart_off_without_doubling_the_wait() {
        let t0 = Instant::now();
        let mut s = StaleRestart::new(t0);
        assert!(!s.tick(t0 + Duration::from_secs(10), true), "locked: not now");
        assert_eq!(s.interval(), STALE_FIRST);
        assert!(!s.tick(t0 + Duration::from_secs(15), false), "asked again only after the interval");
        assert!(s.tick(t0 + Duration::from_secs(20), false));
        assert_eq!(s.interval(), Duration::from_secs(20));
    }

    #[test]
    fn repairs_that_bring_no_picture_back_give_up_after_12_or_a_minute() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let mut p = NoPicture::default();
        p.repaired();
        assert!(!p.waiting(), "a repair before any loss counts for nothing");
        p.lost(at(0));
        for i in 0..NO_PICTURE_REPAIRS {
            assert!(!p.stuck(at(1 + i as u64)), "repair {i}");
            p.repaired();
        }
        assert!(p.stuck(at(13)), "12 repairs and still no picture");
        // A frame ends it, with how long there was none.
        assert_eq!(p.frame(at(14)), Some(Duration::from_secs(14)));
        assert!(!p.waiting() && !p.stuck(at(100)));
        // Or a minute, however few the repairs (4 s apart in a game).
        p.lost(at(100));
        assert!(!p.say(at(105)));
        assert!(p.say(at(110)), "the user is told after 10 s");
        assert!(!p.stuck(at(159)));
        assert!(p.stuck(at(160)));
        // Windows' secure screen: no picture is expected, the count starts over.
        p.hold(at(160));
        assert!(!p.stuck(at(200)) && !p.say(at(165)));
        assert!(p.stuck(at(220)));
    }
}
