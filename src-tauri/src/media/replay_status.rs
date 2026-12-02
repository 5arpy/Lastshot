//! One truth for "is the instant replay on?" (beta 1, 2026-11-30).
//!
//! The top pill, Home's replay card, the Save button, the tray, the hub and
//! the quit question each read the engine's raw state and decided on their
//! own. In the beta the pill said "off" while Home said "recovering" and Save
//! was refused for 10 minutes, although the engine still held the replay and
//! would have saved it. Everything now reads [`ReplayStatus`], made here from
//! the engine's state, what the user asked for and what the replay holds.
//!
//! Pure and tested with made-up inputs; the frontend has the same rules as a
//! fallback for an engine that does not send it (`src/lib/replayState.ts`).

use serde::{Deserialize, Serialize};

use super::recorder::EngineState;

/// What the replay is doing, in the words every surface uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ReplayPhase {
    /// Not wanted, nothing kept.
    #[default]
    Off,
    /// Turned on, the first frames are not there yet.
    Starting,
    /// Keeping the last moments.
    On,
    /// On, but not keeping new footage right now (no game in front with
    /// "Pause outside games", the game needs the room, memory is full).
    Paused,
    /// Wanted, and capture stopped working: Lastshot repairs it by itself.
    Recovering,
    /// Wanted, and Lastshot gave up (or the engine failed before it ran):
    /// the user has to turn it on again.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ReplayStatus {
    pub phase: ReplayPhase,
    /// The switch shows "on" (the user wants it and Lastshot is on it).
    pub switch_on: bool,
    /// A Save now writes a clip (the replay holds frames, also while it
    /// recovers: the moment is never lost).
    pub can_save: bool,
    /// Seconds the replay holds now.
    pub held_seconds: f32,
    /// Why it is not simply on, in plain words (None when it is on).
    pub reason: Option<String>,
    /// What happens next ("Lastshot keeps trying", "Turn it on again").
    pub next: Option<String>,
    /// Seconds in this phase (a "Starting" that lasts is said as such).
    pub since_seconds: u64,
}

/// Everything the status is made from.
#[derive(Debug, Clone, Default)]
pub struct Inputs {
    pub state: Option<EngineState>,
    pub running: bool,
    /// The user turned it on and has not turned it off (guard::WANTED).
    pub wanted: bool,
    /// The supervisor tried five times and stopped.
    pub gave_up: bool,
    pub holds_history: bool,
    pub ring_frames: u32,
    pub buffered_seconds: f32,
    pub privacy_active: bool,
    pub replay_paused: bool,
    pub memory_paused: bool,
    /// Seconds in the engine's current state.
    pub state_seconds: u64,
    pub last_error: Option<String>,
    pub notice: Option<String>,
    /// Extra words about the capture method's own retry (the DupProbe line).
    pub retry_line: Option<String>,
    /// A long replay's disk part is short of space: it holds less than its
    /// length (`disk_ring`).
    pub disk_full: bool,
}

/// A "Starting" longer than this is said as a recovery with its reason.
pub const STARTING_TOO_LONG_S: u64 = 15;

const KEEPS_TRYING: &str = "Lastshot keeps trying by itself; what the replay held can still be saved.";

pub fn status(i: &Inputs) -> ReplayStatus {
    use ReplayPhase::*;
    let state = i.state.unwrap_or(EngineState::Idle);
    let holds = i.ring_frames > 0 && (i.running || i.holds_history);
    let mut reason: Option<String> = None;
    let mut next: Option<String> = None;
    let phase = match state {
        EngineState::Buffering | EngineState::Flushing if i.running => {
            if i.privacy_active {
                reason = Some("No game is in front (Pause outside games).".into());
                Paused
            } else if i.memory_paused {
                reason = Some("Memory is almost full.".into());
                next = Some("It goes on by itself when memory frees up.".into());
                Paused
            } else if i.replay_paused {
                reason = Some("Paused to leave the game room.".into());
                Paused
            } else {
                if i.disk_full {
                    reason = Some("The drive is short of space, so the replay holds less than its length.".into());
                    next = Some("Free some space and it fills up again by itself.".into());
                }
                On
            }
        }
        // The supervisor gave up: stopped, whatever the engine still says
        // (it stops a running engine in Error when it gives up).
        EngineState::Starting | EngineState::Recovering | EngineState::Error | EngineState::Idle if i.gave_up && i.wanted => {
            reason = i.last_error.clone().or_else(|| Some("The replay could not start.".into()));
            next = Some("Turn it on again to try once more.".into());
            Failed
        }
        EngineState::Starting if i.running && i.state_seconds < STARTING_TOO_LONG_S => Starting,
        EngineState::Starting | EngineState::Recovering | EngineState::Error if i.running => {
            reason = i.notice.clone().or_else(|| i.last_error.clone()).or_else(|| {
                Some(if state == EngineState::Starting {
                    "Capture is taking long to start.".into()
                } else {
                    "Capture stopped working.".into()
                })
            });
            next = Some(match &i.retry_line {
                Some(l) => format!("{l}. {KEEPS_TRYING}"),
                None => KEEPS_TRYING.into(),
            });
            Recovering
        }
        // The engine is not running.
        _ if i.wanted && !i.gave_up => {
            reason = i.last_error.clone().or_else(|| Some("The replay stopped.".into()));
            next = Some(KEEPS_TRYING.into());
            Recovering
        }
        _ if i.wanted || state == EngineState::Error => {
            reason = i.last_error.clone().or_else(|| Some("The replay could not start.".into()));
            next = Some("Turn it on again to try once more.".into());
            Failed
        }
        _ => Off,
    };
    ReplayStatus {
        phase,
        switch_on: matches!(phase, Starting | On | Paused | Recovering),
        can_save: holds && phase != Off,
        held_seconds: if holds { i.buffered_seconds } else { 0.0 },
        reason,
        next,
        since_seconds: i.state_seconds,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_drive_is_said_while_the_replay_stays_on() {
        let mut i = Inputs { state: Some(EngineState::Buffering), running: true, wanted: true, ring_frames: 600, buffered_seconds: 10.0, ..Default::default() };
        assert_eq!(status(&i).reason, None);
        i.disk_full = true;
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::On);
        assert!(s.can_save);
        assert!(s.reason.unwrap().contains("short of space"));
    }

    fn running(state: EngineState) -> Inputs {
        Inputs { state: Some(state), running: true, wanted: true, ring_frames: 600, buffered_seconds: 10.0, ..Default::default() }
    }

    #[test]
    fn on_is_on_everywhere() {
        let s = status(&running(EngineState::Buffering));
        assert_eq!(s.phase, ReplayPhase::On);
        assert!(s.switch_on && s.can_save && s.reason.is_none());
        // A save in progress is still on (the pill never blinks off).
        assert_eq!(status(&running(EngineState::Flushing)).phase, ReplayPhase::On);
    }

    /// The beta bug: Home said recovering, the pill said off, Save refused.
    #[test]
    fn recovering_keeps_the_switch_on_and_save_open_while_the_replay_holds_frames() {
        let mut i = running(EngineState::Recovering);
        i.notice = Some("No picture from the screen right now".into());
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Recovering);
        assert!(s.switch_on, "the pill and the switch say on");
        assert!(s.can_save, "what it held can be saved");
        assert_eq!(s.reason.as_deref(), Some("No picture from the screen right now"));
        assert!(s.next.as_deref().unwrap().contains("keeps trying"));
        // An engine in Error that still retries is recovering, not failed.
        let mut e = running(EngineState::Error);
        e.last_error = Some("encoder: busy".into());
        assert_eq!(status(&e).phase, ReplayPhase::Recovering);
        assert_eq!(status(&e).reason.as_deref(), Some("encoder: busy"));
    }

    #[test]
    fn a_start_that_lasts_is_said_as_a_recovery_with_its_reason() {
        let mut i = running(EngineState::Starting);
        i.ring_frames = 0;
        i.state_seconds = 3;
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Starting);
        assert!(!s.can_save, "nothing held yet");
        i.state_seconds = 20;
        i.retry_line = Some("Desktop duplication failed on this screen 1 time; Graphics Capture is used".into());
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Recovering);
        assert!(s.next.unwrap().starts_with("Desktop duplication failed"));
    }

    #[test]
    fn a_stopped_engine_the_user_wants_is_recovering_until_the_supervisor_gives_up() {
        let mut i = Inputs { state: Some(EngineState::Idle), wanted: true, holds_history: true, ring_frames: 300, buffered_seconds: 5.0, ..Default::default() };
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Recovering);
        assert!(s.switch_on && s.can_save, "a failed restart keeps its history for a Save");
        i.gave_up = true;
        i.holds_history = false;
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Failed);
        assert!(!s.switch_on && !s.can_save);
        assert!(s.next.unwrap().starts_with("Turn it on again"));
    }

    #[test]
    fn a_running_engine_in_error_after_the_supervisor_gave_up_is_stopped() {
        let mut i = running(EngineState::Error);
        i.gave_up = true;
        i.last_error = Some("encoder: busy".into());
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Failed);
        assert!(!s.switch_on, "the toggle starts it again");
        assert_eq!(s.reason.as_deref(), Some("encoder: busy"));
        // Frames flowing again win over an old give-up.
        assert_eq!(status(&Inputs { gave_up: true, ..running(EngineState::Buffering) }).phase, ReplayPhase::On);
    }

    #[test]
    fn off_is_off_and_a_failed_start_says_why() {
        let s = status(&Inputs::default());
        assert_eq!(s.phase, ReplayPhase::Off);
        assert!(!s.switch_on && !s.can_save && s.reason.is_none());
        let s = status(&Inputs { state: Some(EngineState::Error), last_error: Some("No graphics card found".into()), ..Default::default() });
        assert_eq!(s.phase, ReplayPhase::Failed);
        assert_eq!(s.reason.as_deref(), Some("No graphics card found"));
    }

    #[test]
    fn paused_is_on_for_the_switch_and_says_why() {
        let mut i = running(EngineState::Buffering);
        i.privacy_active = true;
        let s = status(&i);
        assert_eq!(s.phase, ReplayPhase::Paused);
        assert!(s.switch_on && s.can_save);
        i.privacy_active = false;
        i.memory_paused = true;
        assert!(status(&i).next.unwrap().contains("memory frees up"));
    }

    #[test]
    fn it_reads_the_same_in_the_frontend() {
        let v = serde_json::to_value(status(&running(EngineState::Recovering))).unwrap();
        assert_eq!(v["phase"], "recovering");
        assert_eq!(v["switch_on"], true);
        assert_eq!(v["can_save"], true);
    }
}

/// IPC / status timings for the release opt-level check (ignored by default).
#[cfg(test)]
mod bench {
    use super::*;
    use crate::bench_util::bench;

    #[test]
    #[ignore]
    fn bench_status_poll_json() {
        let inp = Inputs { state: Some(EngineState::Buffering), running: true, wanted: true, ring_frames: 1800, buffered_seconds: 30.0, ..Inputs::default() };
        bench("replay_status_compute_and_json", 100, 1000, || {
            let st = status(&inp);
            std::hint::black_box(serde_json::to_string(&st).unwrap());
        });
        let l = crate::media::voice::take_levels();
        bench("audio_levels_json", 200, 1000, || {
            std::hint::black_box(serde_json::to_string(&l).unwrap());
        });
        // A library-sized listing: 2000 clips' worth of small records, as JSON out and back.
        let rows: Vec<serde_json::Value> = (0..2000)
            .map(|i| serde_json::json!({"path": format!("C:/Users/x/Videos/Lastshot/clip_{i}.mp4"), "name": format!("clip_{i}"), "size": 52_000_000u64 + i, "mtimeMs": 1_764_000_000_000u64 + i, "duration": 31.5, "game": "Game", "tags": ["a", "b"], "favorite": i % 7 == 0}))
            .collect();
        bench("json_serialize_2000_row_listing", 1, 100, || {
            std::hint::black_box(serde_json::to_string(&rows).unwrap());
        });
        let text = serde_json::to_string(&rows).unwrap();
        bench("json_parse_2000_row_listing", 1, 100, || {
            std::hint::black_box(serde_json::from_str::<Vec<serde_json::Value>>(&text).unwrap());
        });
    }
}
