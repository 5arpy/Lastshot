//! Marks: one key marks the live replay and the running recording.
//!
//! A mark is a moment: "now minus the pre-roll" (people react late). In a
//! recording it is a time in the file (see `recording::MARKERS`); in the
//! replay buffer it is a time on the ring's own clock (the one the frames are
//! stamped with), turned into a second of the clip when a Save writes the
//! file. A mark pressed inside the clip but within the pre-roll of its start
//! lands at 0:00; one pressed before the clip began is left out. The list is
//! cleared when the replay stops and drops its history. Pressing costs one
//! push (no hook, nothing drawn): silent over a game.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager};

use crate::commands::AppState;

const HNS: i64 = 10_000_000;
/// Marks older than this are forgotten (a replay never holds that much).
const KEEP_HNS: i64 = 2 * 3600 * HNS;
const MAX_LIVE: usize = 200;
/// A second press this close to the last one is the same mark.
const SAME_HNS: i64 = HNS / 2;

/// Marked moments of the live replay on the ring clock: (the moment, the press), hns.
static REPLAY: Mutex<VecDeque<(i64, i64)>> = Mutex::new(VecDeque::new());
/// Which timelines the last press marked: (replay, recording).
static LAST: Mutex<(bool, bool)> = Mutex::new((true, true));
/// A Save wrote clips since the last press.
static SAVED_SINCE: AtomicBool = AtomicBool::new(false);

/// The replay stopped and dropped its history: its marks go with it.
pub fn reset() {
    REPLAY.lock().clear();
}

/// Seconds into a clip that spans `start..end` (ring clock, hns) for each mark
/// in `q`. Pure, for the tests.
fn span_marks(q: &VecDeque<(i64, i64)>, start: i64, end: i64) -> Vec<f32> {
    let len = (end - start).max(0);
    let mut out: Vec<f32> = q
        .iter()
        .filter(|(at, press)| *press >= start && *at <= end)
        .map(|(at, _)| ((*at - start).clamp(0, len)) as f32 / HNS as f32)
        .collect();
    out.sort_by(|a, b| a.total_cmp(b));
    out
}

/// The marks inside a clip written from frames stamped `start..end`. Marks
/// stay: a longer Save later holds them too.
pub fn for_span(start: i64, end: i64) -> Vec<f32> {
    SAVED_SINCE.store(true, Ordering::Relaxed);
    span_marks(&REPLAY.lock(), start, end)
}

/// How many live-replay marks are still inside the last `window` seconds.
pub fn live_count(window: f32, now: Option<i64>) -> usize {
    let Some(now) = now else { return 0 };
    let from = now - (window * HNS as f32) as i64;
    REPLAY.lock().iter().filter(|(at, _)| *at >= from).count()
}

/// What one press says, in plain words (None when there was nothing to mark).
fn said(replay: Option<usize>, rec: Option<usize>) -> Option<String> {
    Some(match (replay, rec) {
        (Some(a), Some(b)) => format!("Marked ({a} in the replay, {b} in the recording)"),
        (Some(a), None) => format!("Marked ({a} in the replay)"),
        (None, Some(b)) => format!("Marked ({b} in the recording)"),
        (None, None) => return None,
    })
}

/// The save card's words for a mark: (title, detail). `rec_at`: where it
/// landed in the recording (seconds). Pure.
pub fn card_words(replay: Option<usize>, rec: Option<usize>, rec_at: Option<f32>, pre: f32) -> (String, String) {
    let count = |n: usize| if n == 1 { "1 mark".to_string() } else { format!("{n} marks") };
    match (rec, rec_at, replay) {
        (Some(n), Some(at), _) => (format!("Marked {}", crate::save_card::length_words(at)), format!("In the recording \u{b7} {}", count(n))),
        (_, _, Some(n)) => ("Marked".into(), format!("{:.0} s before the press, in the replay \u{b7} {}", pre, count(n))),
        (Some(n), None, None) => ("Marked".into(), format!("In the recording \u{b7} {}", count(n))),
        (None, _, None) => ("Marked".into(), String::new()),
    }
}

/// What the Undo says. `saved`: a clip was saved since the mark was made.
fn undone(replay: bool, rec: bool, saved: bool) -> String {
    match (replay, rec) {
        (false, false) => "No mark to take back".into(),
        (true, _) if saved => "Last mark taken back. A clip you already saved keeps it.".into(),
        (true, true) => "Last mark taken back (replay and recording)".into(),
        (true, false) => "Last mark taken back from the replay".into(),
        (false, true) => "Last mark taken back from the recording".into(),
    }
}

/// The mark key, the tray and the Mark buttons. `announce`: say it in a
/// notice (the key and the tray; a button says it itself). Returns the
/// recording's count, else the replay's; None when there was nothing to mark.
pub fn press(app: &AppHandle, announce: bool) -> Option<usize> {
    let state = app.try_state::<AppState>()?;
    let (pre, save, chime) = {
        let s = state.settings.read();
        (s.marks_preroll.clamp(0.0, 30.0), s.marks_save_clip, s.marks_chime)
    };
    let rec = crate::recording::mark_recording(app, pre);
    let rec_at = rec.and_then(|_| state.engine.recording_status()).map(|r| (r.seconds - pre).max(0.0));
    // The replay itself must be on: the engine also runs for a recording.
    let now = state.engine.mark_clock_hns().filter(|_| state.engine.stats().replay.switch_on);
    let replay = now.map(|now| {
        let mut q = REPLAY.lock();
        q.retain(|(_, p)| now - *p < KEEP_HNS);
        if !q.back().is_some_and(|(_, p)| now - *p < SAME_HNS) {
            q.push_back((now - (pre * HNS as f32) as i64, now));
            if q.len() > MAX_LIVE {
                q.pop_front();
            }
        }
        q.len()
    });
    let Some(text) = said(replay, rec) else {
        if announce {
            crate::recording::notice(app, "Nothing to mark: turn on Instant replay or start a recording first.", "info");
        }
        return None;
    };
    *LAST.lock() = (replay.is_some(), rec.is_some());
    std::thread::spawn(crate::notes::on_mark);
    SAVED_SINCE.store(false, Ordering::Relaxed);
    if rec.is_none() {
        // (a recording's mark already told the windows)
        crate::recording::emit_state(app);
    }
    if chime {
        crate::save_card::play(crate::save_card::Tone::Saved);
    }
    if announce {
        crate::recording::notice(app, text, "info");
        // The same short card as a save (marks can be switched off in Settings).
        let (t, d) = card_words(replay, rec, rec_at, pre);
        crate::save_card::notify(app, crate::save_card::Event::Mark, crate::save_card::Kind::Info, &t, &d, None, None);
    }
    // "Also save a clip": only a replay that is on has anything to save.
    if save && replay.is_some() {
        crate::hotkeys::trigger_save(app.clone());
    }
    rec.or(replay)
}

/// Takes back the last mark, from the timeline(s) the last press marked.
/// Returns what happened in words (None: nothing to take back).
pub fn undo(app: &AppHandle, announce: bool) -> Option<String> {
    let (r, c) = *LAST.lock();
    let mut a = r && REPLAY.lock().pop_back().is_some();
    let mut b = c && crate::recording::unmark_recording(app);
    if !a && !b {
        a = REPLAY.lock().pop_back().is_some();
        b = !a && crate::recording::unmark_recording(app);
    }
    if !a && !b {
        if announce {
            crate::recording::notice(app, undone(false, false, false), "info");
        }
        return None;
    }
    let text = undone(a, b, SAVED_SINCE.load(Ordering::Relaxed));
    *LAST.lock() = (true, true);
    if !b {
        crate::recording::emit_state(app);
    }
    if announce {
        crate::recording::notice(app, text.clone(), "info");
        crate::save_card::notify(app, crate::save_card::Event::Mark, crate::save_card::Kind::Info, "Mark removed", &text, None, None);
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(v: &[(i64, i64)]) -> VecDeque<(i64, i64)> {
        v.iter().map(|&(a, p)| (a * HNS, p * HNS)).collect()
    }

    #[test]
    fn a_mark_lands_at_its_second_of_the_clip() {
        // Clip is ring seconds 100..130; marks at 110 (pressed 115) and 60 (pressed 65).
        let m = span_marks(&q(&[(110, 115), (60, 65)]), 100 * HNS, 130 * HNS);
        assert_eq!(m, vec![10.0], "the mark from before the clip is left out");
        assert_eq!(span_marks(&q(&[(110, 115), (60, 65)]), 50 * HNS, 130 * HNS).len(), 2, "a longer save holds both");
    }

    #[test]
    fn a_press_inside_the_clip_but_inside_the_preroll_lands_at_zero() {
        // Pressed 3 s into the clip with a 5 s pre-roll: the mark is 2 s before the start.
        assert_eq!(span_marks(&q(&[(98, 103)]), 100 * HNS, 130 * HNS), vec![0.0]);
        // Pressed before the clip began: not in it.
        assert!(span_marks(&q(&[(90, 95)]), 100 * HNS, 130 * HNS).is_empty());
        // Pressed after the clip ended but its moment is inside: kept, at its time.
        assert_eq!(span_marks(&q(&[(125, 131)]), 100 * HNS, 130 * HNS), vec![25.0]);
        // A moment after the end is not in it.
        assert!(span_marks(&q(&[(131, 136)]), 100 * HNS, 130 * HNS).is_empty());
    }

    #[test]
    fn a_stopped_replay_forgets_its_marks_and_counts_only_the_buffer() {
        REPLAY.lock().clear();
        REPLAY.lock().push_back((10 * HNS, 12 * HNS));
        REPLAY.lock().push_back((95 * HNS, 96 * HNS));
        assert_eq!(live_count(30.0, Some(100 * HNS)), 1, "the old one left the buffer window");
        assert_eq!(live_count(30.0, None), 0);
        reset();
        assert_eq!(live_count(300.0, Some(100 * HNS)), 0);
    }

    #[test]
    fn one_clear_sentence_per_press() {
        assert_eq!(said(Some(3), None).unwrap(), "Marked (3 in the replay)");
        assert_eq!(said(None, Some(2)).unwrap(), "Marked (2 in the recording)");
        assert_eq!(said(Some(3), Some(2)).unwrap(), "Marked (3 in the replay, 2 in the recording)");
        assert!(said(None, None).is_none(), "nothing to mark says nothing here");
    }

    #[test]
    fn the_mark_card_says_where_the_mark_went() {
        assert_eq!(card_words(None, Some(2), Some(42.4), 5.0), ("Marked 42 s".to_string(), "In the recording \u{b7} 2 marks".to_string()));
        assert_eq!(card_words(None, Some(1), Some(724.0), 5.0).0, "Marked 12:04");
        assert_eq!(card_words(Some(1), None, None, 5.0), ("Marked".to_string(), "5 s before the press, in the replay \u{b7} 1 mark".to_string()));
    }

    #[test]
    fn undo_says_what_really_happened() {
        assert_eq!(undone(false, false, false), "No mark to take back");
        assert!(undone(true, false, true).contains("already saved"));
        assert!(undone(false, true, true).contains("recording"), "a recording's mark was really removed");
        assert!(undone(true, false, false).contains("replay"));
    }
}
