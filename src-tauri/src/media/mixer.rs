//! The clip's sound mixer: any number of streams (apps, outputs, mics) on one
//! timeline of 48 kHz stereo frames on the engine clock.
//!
//! Each stream's packets carry the time Windows stamped on their first frame
//! (QPC). A packet lands where its stamp says, so streams line up with each
//! other and with the video however late they are drained; a stream that
//! sends nothing (an output with nothing playing gives no packets at all) is
//! silence by construction, never a stall. The mix is read a little behind
//! the clock (`DELAY_FRAMES`) so every stream's packets for that moment have
//! arrived; this delay is only in the clip, never in what anyone hears.
//!
//! Cost: one add per sample per stream and a peak per stream per pull; no
//! allocation once the buffers have grown (measured in `bench`).

use std::collections::VecDeque;

pub const RATE: i64 = 48_000;
/// How far behind the clock the mix is read: two Windows audio periods plus
/// the audio thread's poll, with room for a slow drain.
pub const DELAY_FRAMES: i64 = RATE * 80 / 1000;
/// A stamp this far from where the stream's next frame was expected is a
/// real gap (or overlap), not jitter or resampling rounding.
pub const TOLERANCE_FRAMES: i64 = RATE * 20 / 1000;
/// The most a stream may hold ahead (a stamp far in the future is dropped).
const MAX_AHEAD_FRAMES: i64 = RATE * 4;
/// The mix jumps forward instead of filling silence after a longer stall
/// (sleep, a debugger, a stuck driver call).
const MAX_CATCH_UP_FRAMES: i64 = RATE * 2;

/// Which slider a stream's volume follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Pc,
    Mic,
}

struct Stream {
    key: String,
    group: Group,
    /// The separate track this stream also feeds (0-based part), if any.
    part: Option<usize>,
    /// In the clip's mix (false: only on its own track, a side stream).
    in_mix: bool,
    /// Interleaved stereo.
    buf: VecDeque<f32>,
    /// Timeline frame of `buf[0]`.
    start: i64,
    placed: bool,
    peak: f32,
    /// Frames dropped as too late, gaps filled (for the log and the tests).
    late_frames: u64,
    gap_frames: u64,
}

impl Stream {
    fn end(&self) -> i64 {
        self.start + (self.buf.len() / 2) as i64
    }
}

/// What one pull produced.
#[derive(Default)]
pub struct Pulled {
    /// First timeline frame of this pull.
    pub start: i64,
    pub frames: usize,
    /// PC sound (after its volume), interleaved stereo, `frames * 2` long.
    pub pc: Vec<f32>,
    /// Microphones (after their volume).
    pub mic: Vec<f32>,
    /// Per stream (only when asked for): key and its samples after volume.
    pub streams: Vec<(String, Vec<f32>)>,
    /// Each separate track (PC sound parts only; the mic part is `mic`),
    /// interleaved stereo, `frames * 2` long, after the PC volume.
    pub parts: [Vec<f32>; PARTS],
    /// Which parts had a stream assigned during this pull.
    pub part_fed: [bool; PARTS],
}

/// Separate tracks the mixer can fill (Game, Voice chat, Other apps, Mic).
pub const PARTS: usize = 4;

pub struct Mixer {
    streams: Vec<Stream>,
    pos: i64,
    keep_streams: bool,
}

impl Mixer {
    /// A mixer whose first output frame is `start` (the clock now).
    pub fn new(start: i64) -> Self {
        Self { streams: Vec::new(), pos: start, keep_streams: false }
    }

    /// Also hand out each stream's own samples (separate tracks).
    pub fn keep_streams(&mut self, on: bool) {
        self.keep_streams = on;
    }

    /// The next frame the mix will produce.
    pub fn pos(&self) -> i64 {
        self.pos
    }

    pub fn has(&self, key: &str) -> bool {
        self.streams.iter().any(|s| s.key == key)
    }

    pub fn keys(&self) -> Vec<String> {
        self.streams.iter().map(|s| s.key.clone()).collect()
    }

    pub fn add(&mut self, key: &str, group: Group) {
        if !self.has(key) {
            self.streams.push(Stream { key: key.to_string(), group, part: None, in_mix: true, buf: VecDeque::new(), start: self.pos, placed: false, peak: 0.0, late_frames: 0, gap_frames: 0 });
        }
    }

    /// Which separate track a stream also feeds (`None`: only the mix), and
    /// whether it is in the mix at all (a side stream feeds only its track).
    pub fn set_part(&mut self, key: &str, part: Option<usize>, in_mix: bool) {
        if let Some(s) = self.streams.iter_mut().find(|s| s.key == key) {
            s.part = part.filter(|p| *p < PARTS);
            s.in_mix = in_mix;
        }
    }

    pub fn remove(&mut self, key: &str) {
        self.streams.retain(|s| s.key != key);
    }

    /// Frames dropped as late and gap frames filled, for one stream.
    pub fn counts(&self, key: &str) -> (u64, u64) {
        self.streams.iter().find(|s| s.key == key).map(|s| (s.late_frames, s.gap_frames)).unwrap_or((0, 0))
    }

    /// Adds a packet: `samples` interleaved stereo at 48 kHz, its first frame
    /// stamped at timeline frame `at` (None when Windows gave no stamp: it
    /// follows the stream's last packet).
    pub fn push(&mut self, key: &str, at: Option<i64>, samples: &[f32]) {
        let pos = self.pos;
        let Some(s) = self.streams.iter_mut().find(|s| s.key == key) else { return };
        let n = (samples.len() / 2) as i64;
        if n == 0 {
            return;
        }
        let mut data = &samples[..(n as usize) * 2];
        let end = s.end();
        match at {
            Some(at) if at > pos + MAX_AHEAD_FRAMES => return,
            Some(at) if !s.placed || s.buf.is_empty() && (at - end).abs() > TOLERANCE_FRAMES => {
                // First packet, or the first after a silence: where it says.
                s.buf.clear();
                s.start = at;
                s.placed = true;
            }
            Some(at) => {
                let diff = at - end;
                if diff > TOLERANCE_FRAMES {
                    // A gap inside the stream: silence where nothing came.
                    s.gap_frames += diff as u64;
                    s.buf.extend(std::iter::repeat(0.0).take(diff as usize * 2));
                } else if diff < -TOLERANCE_FRAMES {
                    // Overlaps what is already queued: keep what is new.
                    let skip = ((-diff) as usize).min(n as usize);
                    data = &data[skip * 2..];
                }
            }
            None => {
                if !s.placed || s.buf.is_empty() && end < pos {
                    s.buf.clear();
                    s.start = pos.max(end);
                    s.placed = true;
                }
            }
        }
        s.buf.extend(data.iter().copied());
        // Never hold more than a few seconds (a stream far ahead of the mix).
        let max = (MAX_AHEAD_FRAMES as usize + DELAY_FRAMES as usize) * 2;
        if s.buf.len() > max {
            let cut = s.buf.len() - max;
            let cut = cut - cut % 2;
            s.buf.drain(..cut);
            s.start += (cut / 2) as i64;
        }
    }

    /// Mixes every frame up to (not including) `until`: streams without
    /// data for a frame add silence there; data older than the mix's
    /// position is dropped as late. Volumes are linear gains per group.
    pub fn pull(&mut self, until: i64, pc_gain: f32, mic_gain: f32, out: &mut Pulled) {
        out.pc.clear();
        out.mic.clear();
        out.streams.clear();
        for p in out.parts.iter_mut() {
            p.clear();
        }
        out.part_fed = [false; PARTS];
        if until - self.pos > MAX_CATCH_UP_FRAMES {
            self.pos = until - DELAY_FRAMES.min(until - self.pos);
        }
        out.start = self.pos;
        let frames = (until - self.pos).max(0) as usize;
        out.frames = frames;
        if frames == 0 {
            return;
        }
        out.pc.resize(frames * 2, 0.0);
        out.mic.resize(frames * 2, 0.0);
        for s in &self.streams {
            if let Some(p) = s.part {
                out.part_fed[p] = true;
            }
        }
        for (p, fed) in out.parts.iter_mut().zip(out.part_fed) {
            if fed {
                p.resize(frames * 2, 0.0);
            }
        }
        let keep = self.keep_streams;
        for s in &mut self.streams {
            // Late data: before the mix's position.
            if s.start < self.pos {
                let late = ((self.pos - s.start) as usize).min(s.buf.len() / 2);
                s.late_frames += late as u64;
                s.buf.drain(..late * 2);
                s.start += late as i64;
                if s.buf.is_empty() {
                    s.start = s.start.max(self.pos);
                }
            }
            let gain = match s.group {
                Group::Pc => pc_gain,
                Group::Mic => mic_gain,
            };
            let mut own = if keep { vec![0.0f32; frames * 2] } else { Vec::new() };
            let first = (s.start - self.pos).max(0) as usize;
            let avail = s.buf.len() / 2;
            let take = avail.min(frames.saturating_sub(first));
            let in_mix = s.in_mix;
            let (dst, part) = match s.group {
                Group::Pc => (&mut out.pc, s.part.map(|p| &mut out.parts[p])),
                Group::Mic => (&mut out.mic, s.part.map(|p| &mut out.parts[p])),
            };
            let mut part = part;
            let mut peak = 0.0f32;
            for (i, v) in s.buf.drain(..take * 2).enumerate() {
                let x = v * gain;
                peak = peak.max(x.abs());
                if in_mix {
                    dst[first * 2 + i] += x;
                }
                if let Some(p) = part.as_mut() {
                    p[first * 2 + i] += x;
                }
                if keep {
                    own[first * 2 + i] = x;
                }
            }
            s.start += take as i64;
            if s.buf.is_empty() && s.start < until {
                s.start = until;
            }
            s.peak = s.peak.max(peak);
            if keep {
                out.streams.push((s.key.clone(), own));
            }
        }
        self.pos = until;
    }

    /// The loudest sample of each stream since the last call (after its
    /// volume), and resets them.
    pub fn take_peaks(&mut self) -> Vec<(String, f32)> {
        self.streams.iter_mut().map(|s| (s.key.clone(), std::mem::take(&mut s.peak))).collect()
    }
}

/// Engine-clock 100 ns units to timeline frames (and back).
pub fn frame_of_hns(hns: i64) -> i64 {
    (hns as i128 * RATE as i128 / 10_000_000) as i64
}
pub fn hns_of_frame(frame: i64) -> i64 {
    (frame as i128 * 10_000_000 / RATE as i128) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(frames: usize, v: f32) -> Vec<f32> {
        vec![v; frames * 2]
    }

    #[test]
    fn two_streams_line_up_by_their_stamps_not_by_arrival() {
        let mut m = Mixer::new(0);
        m.add("game", Group::Pc);
        m.add("discord", Group::Pc);
        // The game's packet for frames 0..480 arrives after Discord's for 480..960.
        m.push("discord", Some(480), &tone(480, 0.25));
        m.push("game", Some(0), &tone(480, 0.5));
        m.push("game", Some(480), &tone(480, 0.5));
        let mut p = Pulled::default();
        m.pull(960, 1.0, 1.0, &mut p);
        assert_eq!(p.frames, 960);
        assert_eq!(p.pc[0], 0.5);
        assert_eq!(p.pc[2 * 479], 0.5);
        assert_eq!(p.pc[2 * 480], 0.75);
    }

    #[test]
    fn a_stream_that_sends_nothing_is_silence_and_never_holds_the_mix() {
        let mut m = Mixer::new(1000);
        m.add("vb3", Group::Pc);
        m.add("mic", Group::Mic);
        m.push("mic", Some(1000), &tone(960, 0.1));
        let mut p = Pulled::default();
        m.pull(1960, 1.0, 1.0, &mut p);
        assert_eq!(p.frames, 960);
        assert!(p.pc.iter().all(|x| *x == 0.0));
        assert!(p.mic.iter().all(|x| (*x - 0.1).abs() < 1e-6));
        assert_eq!(m.pos(), 1960);
    }

    #[test]
    fn a_gap_inside_a_stream_is_silence_where_nothing_came() {
        let mut m = Mixer::new(0);
        m.add("a", Group::Pc);
        m.push("a", Some(0), &tone(480, 0.5));
        // 100 ms missing, then sound again.
        m.push("a", Some(480 + 4800), &tone(480, 0.5));
        let mut p = Pulled::default();
        m.pull(480 + 4800 + 480, 1.0, 1.0, &mut p);
        assert_eq!(p.pc[2 * 479], 0.5);
        assert_eq!(p.pc[2 * 480], 0.0);
        assert_eq!(p.pc[2 * (480 + 4799)], 0.0);
        assert_eq!(p.pc[2 * (480 + 4800)], 0.5);
        assert_eq!(m.counts("a").1, 4800);
    }

    #[test]
    fn jitter_within_the_tolerance_stays_contiguous() {
        let mut m = Mixer::new(0);
        m.add("a", Group::Pc);
        m.push("a", Some(0), &tone(441, 0.5));
        // A resampled device's stamps wander a few frames.
        m.push("a", Some(444), &tone(441, 0.5));
        m.push("a", Some(879), &tone(441, 0.5));
        let mut p = Pulled::default();
        m.pull(1323, 1.0, 1.0, &mut p);
        assert!(p.pc.iter().all(|x| *x == 0.5));
        assert_eq!(m.counts("a"), (0, 0));
    }

    #[test]
    fn late_data_is_dropped_not_shifted() {
        let mut m = Mixer::new(0);
        m.add("a", Group::Pc);
        let mut p = Pulled::default();
        m.pull(960, 1.0, 1.0, &mut p);
        // A packet for frames 480..1440 comes after the mix passed 960.
        m.push("a", Some(480), &tone(960, 0.5));
        m.pull(1920, 1.0, 1.0, &mut p);
        assert_eq!(p.start, 960);
        assert_eq!(p.pc[0], 0.5);
        assert_eq!(p.pc[2 * 479], 0.5);
        assert_eq!(p.pc[2 * 480], 0.0);
        assert_eq!(m.counts("a").0, 480);
    }

    #[test]
    fn volumes_follow_their_group_and_streams_can_be_kept_apart() {
        let mut m = Mixer::new(0);
        m.keep_streams(true);
        m.add("game", Group::Pc);
        m.add("mic1", Group::Mic);
        m.add("mic2", Group::Mic);
        m.push("game", Some(0), &tone(100, 0.5));
        m.push("mic1", Some(0), &tone(100, 0.2));
        m.push("mic2", Some(0), &tone(100, 0.2));
        let mut p = Pulled::default();
        m.pull(100, 0.5, 2.0, &mut p);
        assert!((p.pc[0] - 0.25).abs() < 1e-6);
        assert!((p.mic[0] - 0.8).abs() < 1e-6);
        assert_eq!(p.streams.len(), 3);
        assert!((p.streams[1].1[0] - 0.4).abs() < 1e-6);
        let peaks = m.take_peaks();
        assert!((peaks[0].1 - 0.25).abs() < 1e-6);
        assert_eq!(m.take_peaks()[0].1, 0.0);
    }

    #[test]
    fn streams_feed_their_own_track_and_side_streams_stay_out_of_the_mix() {
        let mut m = Mixer::new(0);
        // Every app in one stream (the mix), the game and Discord on their own beside it.
        m.add("all", Group::Pc);
        m.add("game", Group::Pc);
        m.add("discord", Group::Pc);
        m.add("app", Group::Pc);
        m.set_part("game", Some(0), false);
        m.set_part("discord", Some(1), false);
        // An app picked by itself: in the mix and on its own track.
        m.set_part("app", Some(2), true);
        m.push("all", Some(0), &tone(100, 0.3));
        m.push("game", Some(0), &tone(100, 0.2));
        m.push("discord", Some(10), &tone(50, 0.1));
        m.push("app", Some(0), &tone(100, 0.05));
        let mut p = Pulled::default();
        m.pull(100, 0.5, 1.0, &mut p);
        assert!((p.pc[0] - 0.175).abs() < 1e-6, "the mix is the every-app stream plus the picked app: {}", p.pc[0]);
        assert!((p.parts[0][0] - 0.1).abs() < 1e-6);
        assert_eq!(p.parts[1][0], 0.0, "Discord starts at frame 10");
        assert!((p.parts[1][20] - 0.05).abs() < 1e-6);
        assert!((p.parts[2][0] - 0.025).abs() < 1e-6);
        assert_eq!(p.part_fed, [true, true, true, false]);
        assert!(p.parts[3].is_empty(), "a track nothing feeds costs nothing");
        // Taken off its track: the part is empty on the next pull.
        m.set_part("discord", None, false);
        m.pull(200, 0.5, 1.0, &mut p);
        assert!(!p.part_fed[1] && p.parts[1].is_empty());
    }

    #[test]
    fn after_a_long_stall_the_mix_jumps_instead_of_writing_minutes_of_silence() {
        let mut m = Mixer::new(0);
        m.add("a", Group::Pc);
        let mut p = Pulled::default();
        m.pull(RATE * 60, 1.0, 1.0, &mut p);
        assert!(p.frames as i64 <= DELAY_FRAMES);
        assert_eq!(m.pos(), RATE * 60);
    }

    #[test]
    fn unstamped_packets_follow_each_other_from_the_mix_position() {
        let mut m = Mixer::new(500);
        m.add("a", Group::Pc);
        m.push("a", None, &tone(100, 0.5));
        m.push("a", None, &tone(100, 0.25));
        let mut p = Pulled::default();
        m.pull(700, 1.0, 1.0, &mut p);
        assert_eq!(p.pc[0], 0.5);
        assert_eq!(p.pc[2 * 100], 0.25);
    }

    #[test]
    fn frames_and_hns_round_trip() {
        assert_eq!(frame_of_hns(10_000_000), 48_000);
        assert_eq!(hns_of_frame(48_000), 10_000_000);
        assert_eq!(hns_of_frame(1024), 213_333);
    }

    /// Cost per second of sound with 8 streams (run with --ignored).
    #[test]
    #[ignore]
    fn bench_eight_streams() {
        let mut m = Mixer::new(0);
        for i in 0..8 {
            m.add(&format!("s{i}"), if i < 6 { Group::Pc } else { Group::Mic });
        }
        let pkt = tone(480, 0.1);
        let mut p = Pulled::default();
        let t = std::time::Instant::now();
        let mut f = 0i64;
        for _ in 0..(100 * 60) {
            for i in 0..8 {
                m.push(&format!("s{i}"), Some(f), &pkt);
            }
            f += 480;
            m.pull(f, 1.0, 1.0, &mut p);
        }
        let per_s = t.elapsed().as_secs_f64() / 60.0;
        eprintln!("mixer: 8 streams, {:.3} ms of CPU per second of sound ({:.4}% of one core)", per_s * 1000.0, per_s * 100.0);
    }
}
