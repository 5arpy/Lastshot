//! A saved clip checks itself: was its picture black (or frozen) the whole
//! time, and does its sound hold what the user expects? Both come from
//! samples the engine takes anyway, so the check costs nothing:
//! - the picture: the black-frame probe already shrinks one frame a second to
//!   32x18 on the graphics card; its dark share and a fingerprint of those
//!   2 KB are kept here;
//! - the sound: once a second the audio thread notes, per source (PC sound
//!   and the mic), its loudest sample and what it was doing (recorded,
//!   missing, waiting for the app, muted in clips, muted in Windows).
//!
//! A black or frozen picture, or a source that was wanted and missing, is a
//! failure: the save says so in the log and to the user, with what to try.
//! A source the user turned down or muted, and a quiet moment, are said as
//! information, because they are the user's own doing or legitimate.

use std::collections::VecDeque;

use parking_lot::Mutex;

/// One picture sample: when, black or not, and a fingerprint of the 32x18
/// thumbnail (the same fingerprint again and again = a frozen picture).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PictureSample {
    pub pts_hns: i64,
    pub black: bool,
    pub print: u64,
}

/// What a source did during one second (`SoundSample::pc` / `mic`).
pub mod mark {
    /// Not wanted in clips.
    pub const OFF: u8 = 0;
    /// Recorded.
    pub const OK: u8 = 1;
    /// Wanted, but nothing was recorded (device lost, failed, no encoder).
    pub const MISSING: u8 = 2;
    /// Per-app sound "Only X" and X was not running.
    pub const WAITING: u8 = 3;
    /// Muted in clips (the control bar) or its clip volume at 0 %.
    pub const MUTED_CLIP: u8 = 4;
    /// Windows had the mic muted.
    pub const MUTED_WINDOWS: u8 = 5;
}

/// One second of sound: when it ended, the loudest sample of each source
/// (0.0-1.0), and what each source was doing.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SoundSample {
    pub pts_hns: i64,
    /// PC sound.
    pub peak: f32,
    pub mic_peak: f32,
    pub pc: u8,
    pub mic: u8,
}

impl SoundSample {
    /// A second of PC sound only (older callers and tests).
    pub fn pc_only(pts_hns: i64, peak: f32) -> Self {
        Self { pts_hns, peak, mic_peak: 0.0, pc: mark::OK, mic: mark::OFF }
    }
}

/// Samples kept: an hour at one a second is far more than any replay window.
const KEEP: usize = 3_600;

static PICTURE: Mutex<VecDeque<PictureSample>> = Mutex::new(VecDeque::new());
static SOUND: Mutex<VecDeque<SoundSample>> = Mutex::new(VecDeque::new());
/// The latest reason each source was missing (PC sound, mic), in plain words.
static REASONS: Mutex<[Option<String>; 2]> = Mutex::new([None, None]);

fn push<T>(q: &Mutex<VecDeque<T>>, v: T) {
    let mut q = q.lock();
    if q.len() >= KEEP {
        q.pop_front();
    }
    q.push_back(v);
}

pub fn note_picture(s: PictureSample) {
    push(&PICTURE, s);
}

pub fn note_sound(s: SoundSample) {
    push(&SOUND, s);
}

/// Why a source is missing right now (said in the clip's message).
pub fn note_reason(pc: bool, why: &str) {
    let mut r = REASONS.lock();
    let slot = &mut r[if pc { 0 } else { 1 }];
    if slot.as_deref() != Some(why) {
        *slot = Some(why.to_string());
    }
}

/// The engine starts over (new run): old samples don't belong to it.
pub fn clear() {
    PICTURE.lock().clear();
    SOUND.lock().clear();
    *REASONS.lock() = [None, None];
}

/// Which sources the user wants in clips.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Wanted {
    pub pc: bool,
    pub mic: bool,
}

impl Wanted {
    pub fn any(&self) -> bool {
        self.pc || self.mic
    }
}

/// What a clip from `from` to `to` (engine clock, 100 ns units) looked and
/// sounded like.
pub fn check_now(from: i64, to: i64, wanted: Wanted, has_audio: bool) -> ClipCheck {
    let pic: Vec<PictureSample> = PICTURE.lock().iter().copied().collect();
    let snd: Vec<SoundSample> = SOUND.lock().iter().copied().collect();
    let mut c = check(&pic, &snd, from, to, wanted, has_audio);
    let r = REASONS.lock().clone();
    c.pc_reason = r[0].clone().filter(|_| c.pc.missing.is_some());
    c.mic_reason = r[1].clone().filter(|_| c.mic.missing.is_some());
    c
}

/// A stretch of a clip, in whole seconds from its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub from_s: u32,
    pub to_s: u32,
    /// Seconds in that state (may be fewer than `to_s - from_s` if it came and went).
    pub secs: u32,
    /// Covers (about) the whole clip.
    pub whole: bool,
    /// Runs to the end of the clip.
    pub to_end: bool,
}

/// One source of a clip: the stretches it was not recorded as wanted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SourceCheck {
    pub missing: Option<Span>,
    pub waiting: Option<Span>,
    pub muted_clip: Option<Span>,
    pub muted_windows: Option<Span>,
}

impl SourceCheck {
    fn is_ok(&self) -> bool {
        *self == SourceCheck::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClipCheck {
    /// Nearly every picture sample was black.
    pub black: bool,
    /// The picture never changed (and wasn't black).
    pub frozen: bool,
    /// PC sound was wanted and recorded, and nothing was heard.
    pub silent: bool,
    /// Sound was wanted and the clip has no sound track.
    pub no_track: bool,
    pub pc: SourceCheck,
    pub mic: SourceCheck,
    /// Why PC sound / the mic was missing (from the audio thread).
    pub pc_reason: Option<String>,
    pub mic_reason: Option<String>,
    /// Say "for 40 s" instead of "from 0:12 to 0:52" (a screen recording:
    /// its paused stretches are not in the file, so clock times would lie).
    pub durations_only: bool,
}

/// Picture samples needed before a verdict (a 2 s clip says nothing).
const MIN_PICTURE: usize = 4;
/// Sound seconds needed before a "nothing was heard" verdict.
const MIN_SOUND: usize = 4;
/// Share of black samples that makes a black clip.
const BLACK_SHARE: f32 = 0.9;
/// Below this peak a second counts as silent (about -66 dBFS: dither, hiss).
pub const SILENT_PEAK: f32 = 0.0005;

/// The stretch of `marks` (one per second of the clip, in order) that is `want`.
fn span(marks: &[u8], want: u8) -> Option<Span> {
    let first = marks.iter().position(|&m| m == want)?;
    let last = marks.iter().rposition(|&m| m == want)?;
    let secs = marks.iter().filter(|&&m| m == want).count() as u32;
    let n = marks.len() as u32;
    Some(Span {
        from_s: first as u32,
        to_s: last as u32 + 1,
        secs,
        // One second of slack: the clip's edges don't fall on whole seconds.
        whole: secs + 1 >= n && n >= 1,
        to_end: last as u32 + 1 >= n,
    })
}

fn source(marks: &[u8]) -> SourceCheck {
    SourceCheck {
        missing: span(marks, mark::MISSING),
        waiting: span(marks, mark::WAITING),
        muted_clip: span(marks, mark::MUTED_CLIP),
        muted_windows: span(marks, mark::MUTED_WINDOWS),
    }
}

pub fn check(pic: &[PictureSample], snd: &[SoundSample], from: i64, to: i64, wanted: Wanted, has_audio: bool) -> ClipCheck {
    let mut out = ClipCheck::default();
    let p: Vec<&PictureSample> = pic.iter().filter(|s| s.pts_hns >= from && s.pts_hns <= to).collect();
    if p.len() >= MIN_PICTURE {
        let black = p.iter().filter(|s| s.black).count();
        out.black = black as f32 >= p.len() as f32 * BLACK_SHARE;
        out.frozen = !out.black && p.iter().all(|s| s.print == p[0].print);
    }
    if !wanted.any() {
        return out;
    }
    if !has_audio {
        out.no_track = true;
        return out;
    }
    let s: Vec<&SoundSample> = snd.iter().filter(|s| s.pts_hns >= from && s.pts_hns <= to).collect();
    if wanted.pc {
        let marks: Vec<u8> = s.iter().map(|x| x.pc).collect();
        out.pc = source(&marks);
        let heard: Vec<&&SoundSample> = s.iter().filter(|x| x.pc == mark::OK).collect();
        if heard.len() >= MIN_SOUND {
            out.silent = heard.iter().all(|x| x.peak < SILENT_PEAK);
        }
    }
    if wanted.mic {
        let marks: Vec<u8> = s.iter().map(|x| x.mic).collect();
        out.mic = source(&marks);
    }
    out
}

/// A warning text that is a real failure (black or stuck picture, a missing
/// sound track or source) and not just "nothing was heard", which is often
/// true. Kept for callers that only have the text; new code uses
/// [`ClipCheck::is_failure`].
pub fn is_failure(message: &str) -> bool {
    message.starts_with("The picture") || message.contains("no sound track")
}

/// "0:12" for a number of seconds.
fn at(s: u32) -> String {
    format!("{}:{:02}", s / 60, s % 60)
}

/// "from 0:12 to the end", "until 0:07", "from 0:03 to 0:09"; or "for
/// about 40 s" when clock times would not match the file.
fn stretch_in(sp: &Span, durations_only: bool) -> String {
    if durations_only {
        return format!("for about {} s", sp.secs);
    }
    if sp.from_s == 0 && !sp.to_end {
        format!("until {}", at(sp.to_s))
    } else if sp.to_end {
        format!("from {} to the end", at(sp.from_s))
    } else {
        format!("from {} to {}", at(sp.from_s), at(sp.to_s))
    }
}

fn because(reason: &Option<String>) -> String {
    match reason.as_deref().map(|r| r.trim().trim_end_matches('.')) {
        Some(r) if !r.is_empty() => format!(" ({r})"),
        _ => String::new(),
    }
}

impl ClipCheck {
    /// Only the sound half (a screen recording: the picture probe watches
    /// the replay's screen, not necessarily what was recorded).
    pub fn sound_part(mut self) -> Self {
        self.black = false;
        self.frozen = false;
        self.durations_only = true;
        self
    }

    pub fn is_ok(&self) -> bool {
        ClipCheck { durations_only: false, ..self.clone() } == ClipCheck::default()
    }

    /// A real failure: worth a Windows notification, and the card says it
    /// in the warning colour.
    pub fn is_failure(&self) -> bool {
        self.black || self.frozen || self.no_track || self.pc.missing.is_some() || self.mic.missing.is_some()
    }

    /// A few words for the clip card ("No mic", "Mic gap", ...), the most
    /// important first. None when the sound is as wanted.
    pub fn badge(&self) -> Option<&'static str> {
        if self.no_track {
            return Some("No sound track");
        }
        if let Some(m) = &self.mic.missing {
            return Some(if m.whole { "No mic" } else { "Mic gap" });
        }
        if let Some(m) = &self.pc.missing {
            return Some(if m.whole { "No PC sound" } else { "PC sound gap" });
        }
        if self.mic.muted_clip.is_some() || self.mic.muted_windows.is_some() {
            return Some("Mic muted");
        }
        if self.pc.waiting.as_ref().is_some_and(|w| w.whole) || self.pc.muted_clip.as_ref().is_some_and(|w| w.whole) {
            return Some("No PC sound");
        }
        if self.silent {
            return Some("Silent");
        }
        None
    }

    /// What the user is told (None when the clip is fine). `method` is the
    /// capture method in use, so the advice fits.
    pub fn message(&self, method: &str) -> Option<String> {
        let mut parts: Vec<String> = Vec::new();
        if self.black {
            let tip = if method.contains("Graphics Capture") {
                "Windows' Graphics Capture gave Lastshot no picture; Lastshot has restarted the capture by itself. If the next clip is black too, turn the instant replay off and on (Home)."
            } else {
                "Windows gave Lastshot no picture of this screen (protected video is black in every recorder). If the game was showing, check that Lastshot records the screen the game is on (the Screen choice next to the replay on Home)."
            };
            parts.push(format!("The picture in this clip is black. {tip}"));
        } else if self.frozen {
            parts.push("The picture in this clip doesn't move. If the game was moving, the capture got stuck: Lastshot restarts it by itself; tell us if it happens again.".into());
        }
        if self.no_track {
            parts.push("This clip has no sound track although sound is on (Settings › Sound).".into());
        } else {
            parts.extend(self.sound_parts());
        }
        (!parts.is_empty()).then(|| parts.join(" "))
    }

    /// The sound half of the message: one sentence per thing worth saying.
    fn sound_parts(&self) -> Vec<String> {
        let mut parts = Vec::new();
        // The mic first: a missing voice is what people notice.
        if let Some(m) = &self.mic.missing {
            let why = because(&self.mic_reason);
            parts.push(if m.whole {
                format!("Your mic isn't in this clip{why}.")
            } else {
                format!("Your mic is missing {}{why}.", stretch_in(m, self.durations_only))
            });
        }
        if let Some(m) = &self.mic.muted_windows {
            parts.push(if m.whole {
                "Your mic was muted in Windows, so this clip has no voice.".to_string()
            } else {
                format!("Your mic was muted in Windows {}.", stretch_in(m, self.durations_only))
            });
        }
        if let Some(m) = &self.mic.muted_clip {
            parts.push(if m.whole {
                "Your mic was muted in this clip (the control bar or a 0% mic volume).".to_string()
            } else {
                format!("Your mic was muted {} (the control bar).", stretch_in(m, self.durations_only))
            });
        }
        if let Some(m) = &self.pc.missing {
            let why = because(&self.pc_reason);
            parts.push(if m.whole {
                format!("This clip has no PC sound{why}.")
            } else {
                format!("PC sound is missing {}{why}.", stretch_in(m, self.durations_only))
            });
        }
        if let Some(w) = &self.pc.waiting {
            parts.push(if w.whole {
                "No PC sound: you record only one app's sound, and it wasn't running.".to_string()
            } else {
                format!("No PC sound {}: the one app you record wasn't running.", stretch_in(w, self.durations_only))
            });
        }
        if let Some(m) = &self.pc.muted_clip {
            if m.whole {
                parts.push("PC sound was at 0% in clips.".into());
            }
        }
        if self.silent && self.pc.missing.is_none() {
            parts.push("No sound in this clip. If nothing was playing, that is fine; if the game was loud, it plays on another output device than the Windows default, which is the one Lastshot records.".into());
        }
        parts
    }

    /// Short words for the log line.
    pub fn log_words(&self) -> String {
        let mut w: Vec<String> = Vec::new();
        if self.black {
            w.push("BLACK picture".into());
        }
        if self.frozen {
            w.push("FROZEN picture".into());
        }
        if self.no_track {
            w.push("NO sound track".into());
        }
        if self.silent {
            w.push("SILENT sound".into());
        }
        for (name, s) in [("PC sound", &self.pc), ("mic", &self.mic)] {
            if let Some(m) = &s.missing {
                w.push(format!("{name} MISSING {} s", m.secs));
            }
            if let Some(m) = &s.waiting {
                w.push(format!("{name} waiting for the app {} s", m.secs));
            }
            if let Some(m) = &s.muted_clip {
                w.push(format!("{name} muted in clips {} s", m.secs));
            }
            if let Some(m) = &s.muted_windows {
                w.push(format!("{name} muted in Windows {} s", m.secs));
            }
        }
        if w.is_empty() {
            "picture and sound ok".into()
        } else {
            w.join(", ")
        }
    }

    /// True when only the sound has something to say (for the toast title).
    pub fn sound_only(&self) -> bool {
        !self.black && !self.frozen && (!self.pc.is_ok() || !self.mic.is_ok() || self.silent || self.no_track)
    }
}

/// A cheap fingerprint of the probe's 32x18 thumbnail (FNV-1a).
pub fn fingerprint(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: i64 = 10_000_000;
    const PC: Wanted = Wanted { pc: true, mic: false };
    const BOTH: Wanted = Wanted { pc: true, mic: true };
    const NONE: Wanted = Wanted { pc: false, mic: false };

    fn pics(black: &[bool], prints: &[u64]) -> Vec<PictureSample> {
        black
            .iter()
            .zip(prints)
            .enumerate()
            .map(|(i, (&b, &p))| PictureSample { pts_hns: i as i64 * S, black: b, print: p })
            .collect()
    }

    fn sounds(peaks: &[f32]) -> Vec<SoundSample> {
        peaks.iter().enumerate().map(|(i, &p)| SoundSample::pc_only(i as i64 * S, p)).collect()
    }

    /// Ten seconds of PC sound and mic, the mic in the given state per second.
    fn with_mic(mic: &[u8]) -> Vec<SoundSample> {
        mic.iter()
            .enumerate()
            .map(|(i, &m)| SoundSample { pts_hns: i as i64 * S, peak: 0.3, mic_peak: 0.1, pc: mark::OK, mic: m })
            .collect()
    }

    fn moving() -> Vec<PictureSample> {
        pics(&[false; 10], &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    }

    #[test]
    fn a_black_clip_is_flagged() {
        // The user's broken CS2 clips: a black picture all the way.
        let p = pics(&[true; 10], &[1; 10]);
        let c = check(&p, &sounds(&[0.3; 10]), 0, 9 * S, PC, true);
        assert!(c.black && !c.frozen && !c.silent);
        assert!(c.message("Graphics Capture (duplication failed)").unwrap().contains("black"));
        assert!(c.is_failure());
    }

    #[test]
    fn a_moving_picture_with_sound_is_fine() {
        let c = check(&moving(), &sounds(&[0.2; 10]), 0, 9 * S, PC, true);
        assert!(c.is_ok(), "{c:?}");
        assert_eq!(c.message("Desktop duplication"), None);
        assert_eq!(c.badge(), None);
    }

    #[test]
    fn a_short_black_moment_is_not_a_black_clip() {
        // A loading screen for 2 s of a 10 s clip.
        let mut b = [false; 10];
        b[3] = true;
        b[4] = true;
        let p = pics(&b, &[1, 2, 3, 3, 3, 4, 5, 6, 7, 8]);
        assert!(!check(&p, &[], 0, 9 * S, NONE, false).black);
    }

    #[test]
    fn a_frozen_picture_is_flagged() {
        let p = pics(&[false; 8], &[7; 8]);
        let c = check(&p, &[], 0, 7 * S, NONE, false);
        assert!(c.frozen && !c.black);
    }

    #[test]
    fn silence_is_flagged_only_when_sound_is_wanted() {
        let p = pics(&[false; 8], &[1, 2, 3, 4, 5, 6, 7, 8]);
        let quiet = sounds(&[0.0; 8]);
        assert!(check(&p, &quiet, 0, 7 * S, PC, true).silent);
        assert!(!check(&p, &quiet, 0, 7 * S, NONE, true).silent);
        // One loud second is enough to call it sound.
        let mut peaks = [0.0f32; 8];
        peaks[5] = 0.4;
        assert!(!check(&p, &sounds(&peaks), 0, 7 * S, PC, true).silent);
        // Sound on, no track at all.
        assert!(check(&p, &[], 0, 7 * S, PC, false).no_track);
        assert_eq!(check(&p, &quiet, 0, 7 * S, PC, true).badge(), Some("Silent"));
    }

    #[test]
    fn samples_outside_the_clip_do_not_count() {
        // Black before the clip, fine inside it.
        let mut p = pics(&[true; 20], &[1; 20]);
        for (i, s) in p.iter_mut().enumerate().skip(10) {
            s.black = false;
            s.print = i as u64;
        }
        assert!(check(&p, &[], 10 * S, 19 * S, NONE, false).is_ok());
        assert!(check(&p, &[], 0, 9 * S, NONE, false).black);
    }

    #[test]
    fn too_few_samples_give_no_verdict() {
        let p = pics(&[true; 3], &[1; 3]);
        assert!(check(&p, &sounds(&[0.0; 3]), 0, 2 * S, PC, true).is_ok());
    }

    #[test]
    fn fingerprints_differ_for_different_pictures() {
        assert_ne!(fingerprint(&[0, 0, 0, 1]), fingerprint(&[0, 0, 1, 0]));
        assert_eq!(fingerprint(&[5; 64]), fingerprint(&[5; 64]));
    }

    #[test]
    fn only_real_failures_are_notified() {
        let silent = ClipCheck { silent: true, ..Default::default() };
        assert!(!is_failure(&silent.message("x").unwrap()), "no sound heard is information");
        assert!(!silent.is_failure());
        let black = ClipCheck { black: true, ..Default::default() };
        assert!(is_failure(&black.message("x").unwrap()));
        let notrack = ClipCheck { no_track: true, ..Default::default() };
        assert!(is_failure(&notrack.message("x").unwrap()));
    }

    #[test]
    fn a_mic_unplugged_mid_clip_is_a_failure_with_the_time() {
        use mark::*;
        let mic = [OK, OK, OK, MISSING, MISSING, MISSING, MISSING, MISSING, MISSING, MISSING];
        let mut c = check(&moving(), &with_mic(&mic), 0, 9 * S, BOTH, true);
        c.mic_reason = Some("Arctis Nova Mic was unplugged or turned off.".into());
        assert!(c.is_failure());
        assert_eq!(c.badge(), Some("Mic gap"));
        let m = c.message("x").unwrap();
        assert!(m.contains("Your mic is missing from 0:03 to the end (Arctis Nova Mic was unplugged or turned off)"), "{m}");
        // PC sound was fine all along: nothing said about it.
        assert!(!m.contains("PC sound"), "{m}");
    }

    #[test]
    fn a_mic_missing_the_whole_clip_says_so_plainly() {
        let c = check(&moving(), &with_mic(&[mark::MISSING; 10]), 0, 9 * S, BOTH, true);
        assert_eq!(c.badge(), Some("No mic"));
        assert!(c.message("x").unwrap().starts_with("Your mic isn't in this clip"));
    }

    #[test]
    fn the_users_own_mute_is_information_not_a_failure() {
        use mark::*;
        let c = check(&moving(), &with_mic(&[OK, OK, MUTED_CLIP, MUTED_CLIP, MUTED_CLIP, OK, OK, OK, OK, OK]), 0, 9 * S, BOTH, true);
        assert!(!c.is_failure());
        assert_eq!(c.badge(), Some("Mic muted"));
        assert!(c.message("x").unwrap().contains("muted from 0:02 to 0:05"));
        let w = check(&moving(), &with_mic(&[MUTED_WINDOWS; 10]), 0, 9 * S, BOTH, true);
        assert!(!w.is_failure());
        assert!(w.message("x").unwrap().contains("muted in Windows"));
    }

    #[test]
    fn a_mic_not_wanted_is_never_mentioned() {
        let c = check(&moving(), &with_mic(&[mark::MISSING; 10]), 0, 9 * S, PC, true);
        assert!(c.is_ok(), "{c:?}");
    }

    #[test]
    fn per_app_sound_waiting_for_the_game() {
        use mark::*;
        let s: Vec<SoundSample> = (0..10)
            .map(|i| SoundSample { pts_hns: i * S, peak: if i < 4 { 0.0 } else { 0.3 }, mic_peak: 0.0, pc: if i < 4 { WAITING } else { OK }, mic: OFF })
            .collect();
        let c = check(&moving(), &s, 0, 9 * S, PC, true);
        assert!(!c.is_failure());
        assert!(!c.silent, "waiting seconds are not counted as heard silence");
        assert!(c.message("x").unwrap().contains("No PC sound until 0:04"));
    }

    #[test]
    fn pc_sound_lost_is_a_failure() {
        use mark::*;
        let s: Vec<SoundSample> = (0..10).map(|i| SoundSample { pts_hns: i * S, peak: 0.0, mic_peak: 0.0, pc: if i >= 6 { MISSING } else { OK }, mic: OFF }).collect();
        let mut c = check(&moving(), &s, 0, 9 * S, PC, true);
        c.pc_reason = Some("No output device is connected to Windows.".into());
        assert!(c.is_failure());
        assert_eq!(c.badge(), Some("PC sound gap"));
        assert!(c.message("x").unwrap().contains("PC sound is missing from 0:06 to the end (No output device is connected to Windows)"));
        assert!(c.log_words().contains("PC sound MISSING 4 s"));
        // A screen recording says how long, not when (pauses are cut out).
        let r = c.clone().sound_part();
        assert!(r.message("x").unwrap().contains("PC sound is missing for about 4 s"));
    }
}
