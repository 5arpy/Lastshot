//! "Clean up my voice" for the microphone, and the sound meters.
//!
//! The voice chain is small and runs on the audio thread, per 48 kHz stereo
//! block, in this order:
//! 1. low cut at 80 Hz (rumble, desk knocks, fan hum);
//! 2. noise gate: quiet background between words is turned down (not cut
//!    off hard, so it never sounds choppy);
//! 3. compressor: loud and quiet speech end up closer together;
//! 4. limiter: never clips.
//!
//! Meters keep the loudest sample since the last read, per source, and for
//! the mix that goes into the clip (after the limiter, see [`Limiter`]).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

pub const RATE: f32 = 48_000.0;

static CLEAN_VOICE: AtomicBool = AtomicBool::new(false);

/// A level meter every view can read without taking it from the others:
/// peaks are kept per 50 ms slot (the last 400 ms), and a read is the
/// loudest (or, for the limiter, the smallest gain) of the last 150 ms. The
/// old meters swapped the peak to zero on read, so Settings and a Studio
/// window polling at the same time each got part of it.
pub struct Meter {
    stamp: [AtomicU64; SLOTS],
    value: [AtomicU32; SLOTS],
    /// The value of an empty slot: 0.0 for peaks, 1.0 for the limiter gain.
    empty: u32,
    /// true: keep the largest value (peaks); false: the smallest (gain).
    max: bool,
}

const SLOTS: usize = 8;
const SLOT_MS: u64 = 50;
/// A read covers this many slots: 150 ms, more than the views' 100 ms poll.
const READ_SLOTS: u64 = 3;

impl Meter {
    const fn new(empty: f32, max: bool) -> Self {
        Self { stamp: [const { AtomicU64::new(u64::MAX) }; SLOTS], value: [const { AtomicU32::new(0) }; SLOTS], empty: empty.to_bits(), max }
    }

    fn better(&self, a: f32, b: f32) -> bool {
        if self.max {
            a > b
        } else {
            a < b
        }
    }

    /// One value at time slot `t` (50 ms units).
    pub fn note_at(&self, v: f32, t: u64) {
        let i = (t % SLOTS as u64) as usize;
        if self.stamp[i].load(Ordering::Acquire) != t {
            // A new slot: start it from this value (one writer per meter).
            self.value[i].store(self.empty, Ordering::Release);
            self.stamp[i].store(t, Ordering::Release);
        }
        let mut old = self.value[i].load(Ordering::Acquire);
        while self.better(v, f32::from_bits(old)) {
            match self.value[i].compare_exchange_weak(old, v.to_bits(), Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => break,
                Err(x) => old = x,
            }
        }
    }

    /// The value over the last 150 ms before slot `t`, without changing it.
    pub fn read_at(&self, t: u64) -> f32 {
        let mut out = f32::from_bits(self.empty);
        for i in 0..SLOTS {
            let st = self.stamp[i].load(Ordering::Acquire);
            if st != u64::MAX && st <= t && t - st < READ_SLOTS {
                let v = f32::from_bits(self.value[i].load(Ordering::Acquire));
                if self.better(v, out) {
                    out = v;
                }
            }
        }
        out
    }
}

fn slot_now() -> u64 {
    static T0: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    T0.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64 / SLOT_MS
}

static PEAK_GAME: Meter = Meter::new(0.0, true);
static PEAK_MIC: Meter = Meter::new(0.0, true);
static PEAK_CLIP: Meter = Meter::new(0.0, true);
/// The smallest limiter gain (1.0 = not limiting).
static LIMIT_MIN: Meter = Meter::new(1.0, false);
/// The mic is muted in clips and recordings from the control bar / its key
/// (the saved volume is kept). Lives here, next to the audio thread, so an
/// engine restart (a setting, the watchdog) keeps the mute instead of
/// starting from the saved volume while the bar still says "muted".
static MIC_MUTED_IN_CLIPS: AtomicBool = AtomicBool::new(false);

pub fn set_clean_voice(on: bool) {
    CLEAN_VOICE.store(on, Ordering::Release);
}

pub fn clean_voice() -> bool {
    CLEAN_VOICE.load(Ordering::Acquire)
}

pub fn set_mic_muted_in_clips(on: bool) {
    MIC_MUTED_IN_CLIPS.store(on, Ordering::Release);
}

pub fn mic_muted_in_clips() -> bool {
    MIC_MUTED_IN_CLIPS.load(Ordering::Acquire)
}

/// The mic volume the audio thread gets: 0 while it is muted in clips.
pub fn effective_mic_volume(volume: u32) -> u32 {
    if mic_muted_in_clips() {
        0
    } else {
        volume
    }
}

/// A clip-volume setting (0-100 %) in dB, as the Settings label shows it.
pub fn percent_db(percent: u32) -> f32 {
    if percent == 0 {
        f32::NEG_INFINITY
    } else {
        20.0 * (percent as f32 / 100.0).log10()
    }
}

fn bump(meter: &Meter, samples: &[f32]) {
    let peak = samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
    if peak <= 0.0 {
        return;
    }
    meter.note_at(peak, slot_now());
}

/// Records the loudest sample of freshly captured PC sound / microphone audio
/// (after the volume sliders and the voice chain).
pub fn meter_game(samples: &[f32]) {
    bump(&PEAK_GAME, samples);
}
pub fn meter_mic(samples: &[f32]) {
    bump(&PEAK_MIC, samples);
}
/// The mix as it goes into the clip (after the limiter).
pub fn meter_clip(samples: &[f32]) {
    bump(&PEAK_CLIP, samples);
}
fn note_limit(gain: f32) {
    LIMIT_MIN.note_at(gain, slot_now());
}

/// Loudest level per source over the last 150 ms, in dBFS (-100 = silence),
/// and the mix in the clip with how far the limiter turned it down.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    pub game_db: f32,
    pub mic_db: f32,
    /// The recorded mix, after the limiter: what the clip holds.
    pub clip_db: f32,
    /// How far the limiter lowered the mix since the last read (0 = not at all, else negative dB).
    pub limit_db: f32,
}

fn to_db(v: f32) -> f32 {
    if v <= 0.00001 {
        -100.0
    } else {
        (20.0 * v.log10()).max(-100.0)
    }
}

/// Reads the meters; every caller sees the same values (nothing is reset).
pub fn take_levels() -> Levels {
    let t = slot_now();
    let lim = LIMIT_MIN.read_at(t);
    Levels {
        game_db: to_db(PEAK_GAME.read_at(t)),
        mic_db: to_db(PEAK_MIC.read_at(t)),
        clip_db: to_db(PEAK_CLIP.read_at(t)),
        limit_db: if lim >= 0.9999 { 0.0 } else { (20.0 * lim.max(1e-5).log10()).min(0.0) },
    }
}

// ---------------------------------------------------------------------------
// The clip's limiter
// ---------------------------------------------------------------------------

/// The ceiling of the recorded mix: full scale. The limiter acts only when
/// game + mic together would clip; a source alone at up to 0 dBFS passes
/// bit for bit, as it always did. (A -1 dBFS ceiling would leave room for
/// AAC overshoot, but it would also turn down a loud game on its own, which
/// clips never did before; the encoder's own overshoot on such peaks is the
/// same as without a limiter.)
pub const CEILING: f32 = 1.0;
/// Look-ahead, in frames (2.5 ms at 48 kHz). The recording path only: what
/// the user hears never goes through this.
const LOOK: usize = 120;
/// Release, ms: slow enough not to pump on bass, fast enough not to duck a
/// whole second after a gunshot.
const RELEASE_MS: f32 = 80.0;

/// A look-ahead peak limiter on the final mix (game + mic), so a clip is
/// never hard-clipped and no source is pre-scaled: one source alone, or
/// any mix that stays under the ceiling, passes bit for bit.
///
/// How it guarantees the ceiling: for each frame the gain it would need is
/// `need = min(1, CEILING / peak)`. `hold` is the smallest `need` of the
/// last `LOOK` frames, `smooth` the average of `hold` over the last `LOOK`
/// frames, and the output is the input from `LOOK - 1` frames ago times
/// `min(smooth, release)`. Every `hold` in that average includes the frame
/// being output, so the gain is never above what that frame needs; the
/// average makes the gain ramp down over 2.5 ms instead of jumping (no
/// flat tops, no clicks). The delay is hidden: the first `LOOK - 1` output
/// frames (silence) are dropped, so output frame i is input frame i.
pub struct Limiter {
    delay: Vec<[f32; 2]>,
    holds: Vec<f32>,
    hold_sum: f64,
    /// Sliding minimum of `need`: (frame index, need), increasing needs.
    mins: std::collections::VecDeque<(u64, f32)>,
    n: u64,
    gain: f32,
    release: f32,
    /// A left sample whose right one comes with the next buffer.
    carry: Option<f32>,
}

impl Default for Limiter {
    fn default() -> Self {
        Self::new()
    }
}

impl Limiter {
    pub fn new() -> Self {
        Self {
            delay: vec![[0.0; 2]; LOOK],
            holds: vec![1.0; LOOK],
            hold_sum: LOOK as f64,
            mins: std::collections::VecDeque::with_capacity(LOOK + 1),
            n: 0,
            gain: 1.0,
            release: 1.0 - coef(RELEASE_MS),
            carry: None,
        }
    }

    /// Starts over (after a sleep/wake jump): the next `LOOK - 1` frames
    /// prime it again. In place: the audio thread never allocates here.
    pub fn reset(&mut self) {
        self.delay.iter_mut().for_each(|d| *d = [0.0; 2]);
        self.holds.iter_mut().for_each(|h| *h = 1.0);
        self.hold_sum = LOOK as f64;
        self.mins.clear();
        self.n = 0;
        self.gain = 1.0;
        self.carry = None;
    }

    /// Feeds one stereo frame; appends the limited frame from `LOOK - 1`
    /// frames ago once primed.
    #[inline]
    pub fn push(&mut self, l: f32, r: f32, out: &mut Vec<f32>) {
        let i = (self.n % LOOK as u64) as usize;
        let peak = l.abs().max(r.abs());
        let need = if peak > CEILING { CEILING / peak } else { 1.0 };
        while self.mins.back().is_some_and(|&(_, v)| v >= need) {
            self.mins.pop_back();
        }
        self.mins.push_back((self.n, need));
        while self.mins.front().is_some_and(|&(k, _)| k + (LOOK as u64) <= self.n) {
            self.mins.pop_front();
        }
        let hold = self.mins.front().map(|m| m.1).unwrap_or(1.0);
        self.hold_sum += hold as f64 - self.holds[i] as f64;
        self.holds[i] = hold;
        if i == LOOK - 1 {
            // Exact again once per window (no drift of the running sum).
            self.hold_sum = self.holds.iter().map(|&h| h as f64).sum();
        }
        let smooth = ((self.hold_sum / LOOK as f64) as f32).min(1.0);
        let released = self.gain + (1.0 - self.gain) * self.release;
        let mut g = smooth.min(released);
        if g > 0.999_99 && smooth >= 1.0 {
            g = 1.0;
        }
        self.gain = g;
        // The frame from LOOK - 1 frames ago sits in the next slot.
        let j = (i + 1) % LOOK;
        let [dl, dr] = self.delay[j];
        self.delay[i] = [l, r];
        self.n += 1;
        if self.n >= LOOK as u64 {
            if g < 1.0 {
                note_limit(g);
                out.push((dl * g).clamp(-1.0, 1.0));
                out.push((dr * g).clamp(-1.0, 1.0));
            } else {
                out.push(dl);
                out.push(dr);
            }
        }
    }

    /// Feeds interleaved stereo samples (48 kHz: the clip's format). An odd
    /// buffer keeps its last sample for the next call instead of losing it
    /// (which would swap left and right from then on).
    pub fn push_all(&mut self, samples: &[f32], out: &mut Vec<f32>) {
        let mut rest = samples;
        if let Some(l) = self.carry.take() {
            match rest.split_first() {
                Some((r, tail)) => {
                    self.push(l, *r, out);
                    rest = tail;
                }
                None => {
                    self.carry = Some(l);
                    return;
                }
            }
        }
        let mut it = rest.chunks_exact(2);
        for fr in &mut it {
            self.push(fr[0], fr[1], out);
        }
        if let [l] = it.remainder() {
            self.carry = Some(*l);
        }
    }
}

/// Mixes game and mic samples (interleaved stereo, same length) the way the
/// clip does: a plain sum, no pre-scaling; the limiter keeps the ceiling.
pub fn mix_into(lim: &mut Limiter, game: &[f32], mic: &[f32], out: &mut Vec<f32>) {
    for (g, m) in game.chunks_exact(2).zip(mic.chunks_exact(2)) {
        lim.push(g[0] + m[0], g[1] + m[1], out);
    }
}

#[tauri::command]
pub fn get_audio_levels() -> Levels {
    take_levels()
}

fn coef(ms: f32) -> f32 {
    (-1.0 / (ms * 0.001 * RATE)).exp()
}
fn db(v: f32) -> f32 {
    10f32.powf(v / 20.0)
}

/// Second-order high-pass (RBJ cookbook), one state per channel.
#[derive(Clone)]
struct HighPass {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    s: [[f32; 4]; 2],
}

impl HighPass {
    fn new(freq: f32) -> Self {
        let w = 2.0 * std::f32::consts::PI * freq / RATE;
        let alpha = w.sin() / (2.0 * std::f32::consts::FRAC_1_SQRT_2);
        let cos = w.cos();
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 + cos) / 2.0 / a0,
            b1: -(1.0 + cos) / a0,
            b2: (1.0 + cos) / 2.0 / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            s: [[0.0; 4]; 2],
        }
    }
    #[inline]
    fn run(&mut self, ch: usize, x: f32) -> f32 {
        let [x1, x2, y1, y2] = self.s[ch];
        let y = self.b0 * x + self.b1 * x1 + self.b2 * x2 - self.a1 * y1 - self.a2 * y2;
        self.s[ch] = [x, x1, y, y1];
        y
    }
}

/// The microphone chain. Keep one per audio thread; feed it every block.
pub struct VoiceChain {
    hp: HighPass,
    // gate
    gate_env: f32,
    gate_gain: f32,
    gate_open: bool,
    hold_left: u32,
    // compressor
    comp_env: f32,
    // limiter
    lim_gain: f32,
}

const GATE_OPEN_DB: f32 = -46.0;
const GATE_CLOSE_DB: f32 = -52.0;
const GATE_FLOOR: f32 = 0.06; // about -24 dB
const GATE_HOLD_MS: f32 = 180.0;
const COMP_THRESHOLD_DB: f32 = -22.0;
const COMP_RATIO: f32 = 3.0;
const COMP_MAKEUP_DB: f32 = 5.0;
const LIMIT: f32 = 0.89; // -1 dBFS

impl Default for VoiceChain {
    fn default() -> Self {
        Self::new()
    }
}

impl VoiceChain {
    pub fn new() -> Self {
        Self {
            hp: HighPass::new(80.0),
            gate_env: 0.0,
            gate_gain: GATE_FLOOR,
            gate_open: false,
            hold_left: 0,
            comp_env: 0.0,
            lim_gain: 1.0,
        }
    }

    /// Processes interleaved stereo samples in place.
    pub fn process(&mut self, buf: &mut [f32]) {
        let (env_att, env_rel) = (coef(1.0), coef(120.0));
        let (g_att, g_rel) = (coef(3.0), coef(90.0));
        let (c_att, c_rel) = (coef(6.0), coef(150.0));
        let lim_rel = coef(60.0);
        let open = db(GATE_OPEN_DB);
        let close = db(GATE_CLOSE_DB);
        let hold = (GATE_HOLD_MS * 0.001 * RATE) as u32;
        let thr = db(COMP_THRESHOLD_DB);
        let makeup = db(COMP_MAKEUP_DB);

        for fr in buf.chunks_exact_mut(2) {
            let l = self.hp.run(0, fr[0]);
            let r = self.hp.run(1, fr[1]);
            let level = l.abs().max(r.abs());

            // Gate: fast-rising, slow-falling envelope with hysteresis + hold.
            let k = if level > self.gate_env { env_att } else { env_rel };
            self.gate_env = level + k * (self.gate_env - level);
            if self.gate_env > open {
                self.gate_open = true;
                self.hold_left = hold;
            } else if self.gate_env < close {
                if self.hold_left > 0 {
                    self.hold_left -= 1;
                } else {
                    self.gate_open = false;
                }
            }
            let target = if self.gate_open { 1.0 } else { GATE_FLOOR };
            let k = if target > self.gate_gain { g_att } else { g_rel };
            self.gate_gain = target + k * (self.gate_gain - target);

            // Compressor on the gated signal.
            let (l, r) = (l * self.gate_gain, r * self.gate_gain);
            let level = l.abs().max(r.abs());
            let k = if level > self.comp_env { c_att } else { c_rel };
            self.comp_env = level + k * (self.comp_env - level);
            let comp = if self.comp_env > thr {
                (thr / self.comp_env).powf(1.0 - 1.0 / COMP_RATIO)
            } else {
                1.0
            };
            let (l, r) = (l * comp * makeup, r * comp * makeup);

            // Limiter: instant attack, smooth release.
            let peak = l.abs().max(r.abs());
            let want = if peak * self.lim_gain > LIMIT { LIMIT / peak } else { 1.0 };
            self.lim_gain = if want < self.lim_gain { want } else { want + lim_rel * (self.lim_gain - want) };
            fr[0] = (l * self.lim_gain).clamp(-LIMIT, LIMIT);
            fr[1] = (r * self.lim_gain).clamp(-LIMIT, LIMIT);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f32, amp: f32, secs: f32) -> Vec<f32> {
        let n = (secs * RATE) as usize;
        let mut v = Vec::with_capacity(n * 2);
        for i in 0..n {
            let s = amp * (2.0 * std::f32::consts::PI * freq * i as f32 / RATE).sin();
            v.push(s);
            v.push(s);
        }
        v
    }
    fn peak(v: &[f32]) -> f32 {
        v.iter().fold(0.0f32, |m, s| m.max(s.abs()))
    }
    fn run(v: &mut [f32]) {
        let mut c = VoiceChain::new();
        // Feed in audio-thread sized blocks (10 ms).
        for b in v.chunks_mut(960) {
            c.process(b);
        }
    }

    #[test]
    fn quiet_background_is_turned_down() {
        let mut v = tone(1000.0, db(-60.0), 1.0);
        run(&mut v);
        let tail = &v[v.len() / 2..];
        // About 19 dB lower (gate floor -24 dB, then the +5 dB make-up).
        assert!(to_db(peak(tail)) < -76.0, "background {}", to_db(peak(tail)));
    }

    #[test]
    fn speech_level_passes_and_loud_is_evened_out() {
        let mut talk = tone(300.0, db(-30.0), 1.0);
        run(&mut talk);
        let t = to_db(peak(&talk[talk.len() / 2..]));
        assert!((t - -25.0).abs() < 3.0, "speech level {t}");
        let mut loud = tone(300.0, db(-6.0), 1.0);
        run(&mut loud);
        let l = to_db(peak(&loud[loud.len() / 2..]));
        // 24 dB apart going in, much closer coming out, never over -1 dBFS.
        assert!(l - t < 14.0 && l <= -0.9, "loud {l} vs speech {t}");
    }

    #[test]
    fn low_rumble_is_cut() {
        let mut v = tone(30.0, db(-30.0), 1.0);
        run(&mut v);
        let mut ref_ = tone(1000.0, db(-30.0), 1.0);
        run(&mut ref_);
        let a = to_db(peak(&v[v.len() / 2..]));
        let b = to_db(peak(&ref_[ref_.len() / 2..]));
        assert!(b - a > 12.0, "30 Hz {a} dB vs 1 kHz {b} dB");
    }

    fn limited(input: &[f32]) -> Vec<f32> {
        let mut lim = Limiter::new();
        let mut out = Vec::new();
        // Audio-thread sized pieces, odd ones too.
        for b in input.chunks(962) {
            lim.push_all(b, &mut out);
        }
        out
    }

    fn sine(freq: f32, amp: f32, secs: f32) -> Vec<f32> {
        tone(freq, amp, secs)
    }

    #[test]
    fn under_the_ceiling_the_mix_is_bit_exact_and_not_delayed() {
        // One source alone, as loud as -2 dBFS: untouched, sample for sample.
        let game = sine(220.0, db(-2.0), 0.5);
        let out = limited(&game);
        let n = out.len();
        assert!(n >= game.len() - 2 * LOOK, "{n}");
        assert_eq!(&out[..], &game[..n], "passthrough must be exact and aligned");
        // An impulse comes out at the same index it went in (the look-ahead is hidden).
        let mut imp = vec![0.0f32; 4000];
        imp[1000] = 0.5;
        let o = limited(&imp);
        assert_eq!(o[1000], 0.5);
        assert_eq!(o.iter().filter(|s| **s != 0.0).count(), 1);
    }

    #[test]
    fn a_loud_game_with_the_mic_is_never_clipped_or_flat_topped() {
        // A loud game (-1.5 dBFS peaks) and a loud voice: the plain sum
        // reaches about +2.6 dBFS.
        let game = sine(180.0, db(-1.5), 1.0);
        let mic = sine(410.0, db(-3.0), 1.0);
        let mut lim = Limiter::new();
        let mut out = Vec::new();
        mix_into(&mut lim, &game, &mic, &mut out);
        let p = peak(&out);
        assert!(p <= CEILING + 1e-6, "peak {} dBFS", to_db(p));
        // No flat tops: never three equal samples in a row near the ceiling
        // (the old hard clamp made long runs of exactly 1.0).
        let left: Vec<f32> = out.iter().step_by(2).copied().collect();
        let flat = left.windows(3).filter(|w| w[0].abs() > 0.8 && w[0] == w[1] && w[1] == w[2]).count();
        assert_eq!(flat, 0, "flat-topped runs");
        // The limiter only turns down what is too loud: the loudest part
        // stays close to the ceiling (not pre-scaled by -3 dB).
        assert!(to_db(p) > -2.0, "peak {} dBFS", to_db(p));
    }

    #[test]
    fn the_game_is_as_loud_with_the_mic_on_as_without() {
        // The old mix scaled the game by 0.707 (-3 dB) only while the mic was on.
        let game = sine(300.0, db(-12.0), 0.5);
        let silent_mic = vec![0.0f32; game.len()];
        let mut a = Vec::new();
        mix_into(&mut Limiter::new(), &game, &silent_mic, &mut a);
        let alone = limited(&game);
        assert_eq!(a, alone);
        assert!((to_db(peak(&a)) - -12.0).abs() < 0.05, "{}", to_db(peak(&a)));
    }

    #[test]
    fn the_limiter_lets_go_after_a_peak() {
        let mut v = sine(200.0, db(-20.0), 1.0);
        // A gunshot-like burst at 0.2 s.
        for (i, s) in v.iter_mut().enumerate().skip(9600 * 2).take(480 * 2) {
            *s = if i % 2 == 0 { 1.6 } else { -1.6 };
        }
        let out = limited(&v);
        assert!(peak(&out) <= CEILING + 1e-6);
        // Half a second later the quiet tone is back to its own level.
        let tail = &out[48_000 * 2 - 9600..];
        assert!((to_db(peak(tail)) - -20.0).abs() < 0.1, "{}", to_db(peak(tail)));
        let _ = take_levels();
    }

    #[test]
    fn clip_volume_reads_in_db() {
        assert_eq!(percent_db(100), 0.0);
        assert!((percent_db(50) - -6.02).abs() < 0.01);
        assert!(percent_db(0).is_infinite());
        set_mic_muted_in_clips(true);
        assert_eq!(effective_mic_volume(80), 0);
        set_mic_muted_in_clips(false);
        assert_eq!(effective_mic_volume(80), 80);
    }

    #[test]
    fn every_view_reads_the_same_meter() {
        let m = Meter::new(0.0, true);
        m.note_at(0.5, 100);
        m.note_at(0.25, 101);
        // Two views reading at once both get the peak (nothing is taken away).
        assert_eq!(m.read_at(101), 0.5);
        assert_eq!(m.read_at(101), 0.5);
        // 150 ms later it is gone; a slot reused 400 ms later starts fresh.
        assert_eq!(m.read_at(103), 0.25, "the older peak has left the 150 ms window");
        assert_eq!(m.read_at(104), 0.0);
        m.note_at(0.1, 108);
        assert_eq!(m.read_at(108), 0.1);
        let g = Meter::new(1.0, false);
        g.note_at(0.7, 5);
        g.note_at(0.9, 5);
        assert_eq!(g.read_at(6), 0.7, "the limiter shows its deepest cut");
        assert_eq!(g.read_at(9), 1.0);
        meter_mic(&[]);
        assert!(take_levels().mic_db <= 0.0);
    }

    #[test]
    fn a_game_alone_at_full_scale_is_untouched() {
        // Peaks between -1 and 0 dBFS were never turned down before the
        // limiter; they still are not: only a sum over full scale is.
        let game = sine(220.0, db(-0.05), 0.5);
        let out = limited(&game);
        let n = out.len();
        assert_eq!(&out[..], &game[..n]);
        let mut full = vec![0.0f32; 4000];
        full[2000] = 1.0;
        full[2001] = -1.0;
        assert_eq!(limited(&full)[2000..2002], [1.0, -1.0]);
    }

    #[test]
    fn odd_buffers_keep_left_and_right() {
        let v: Vec<f32> = (0..2000).map(|i| if i % 2 == 0 { 0.1 } else { -0.2 }).collect();
        let mut lim = Limiter::new();
        let mut out = Vec::new();
        for b in v.chunks(333) {
            lim.push_all(b, &mut out);
        }
        assert!(out.len() > 1000);
        assert!(out.chunks_exact(2).all(|f| f[0] == 0.1 && f[1] == -0.2));
        // reset() starts over in place.
        let cap = lim.delay.capacity();
        lim.reset();
        assert_eq!(lim.delay.capacity(), cap);
        let mut o2 = Vec::new();
        lim.push_all(&v, &mut o2);
        assert_eq!(o2, v[..o2.len()]);
    }
}

/// Hot-path timings for the release opt-level check (ignored by default).
#[cfg(test)]
mod bench {
    use super::*;
    use crate::bench_util::{bench, Lcg};

    const BLOCK: usize = 480; // 10 ms at 48 kHz

    fn block(amp: f32, seed: u64) -> Vec<f32> {
        let mut r = Lcg(seed);
        (0..BLOCK * 2).map(|i| (i as f32 * 0.05).sin() * amp + r.f() * amp * 0.1).collect()
    }

    #[test]
    #[ignore]
    fn bench_voice_chain_10ms() {
        let src = block(0.3, 1);
        let mut c = VoiceChain::new();
        let mut buf = src.clone();
        bench("voice_chain_process_10ms", 20, 2000, || {
            buf.copy_from_slice(&src);
            c.process(&mut buf);
            std::hint::black_box(&buf);
        });
    }

    #[test]
    #[ignore]
    fn bench_limiter_10ms() {
        // Quiet: under the ceiling (the usual case); loud: mix that clips.
        for (name, amp) in [("limiter_push_all_10ms_quiet", 0.3f32), ("limiter_push_all_10ms_clipping", 1.6)] {
            let src = block(amp, 2);
            let mut lim = Limiter::new();
            let mut out = Vec::with_capacity(BLOCK * 2 + 4);
            bench(name, 20, 2000, || {
                out.clear();
                lim.push_all(&src, &mut out);
                std::hint::black_box(&out);
            });
        }
    }

    #[test]
    #[ignore]
    fn bench_mix_limiter_meters_10ms() {
        let game = block(0.5, 3);
        let mic = block(0.4, 4);
        let mut lim = Limiter::new();
        let mut out = Vec::with_capacity(BLOCK * 2 + 4);
        bench("mix_into_limiter_meters_10ms", 20, 2000, || {
            out.clear();
            mix_into(&mut lim, &game, &mic, &mut out);
            meter_game(&game);
            meter_mic(&mic);
            meter_clip(&out);
            std::hint::black_box(&out);
        });
        let l = take_levels();
        bench("take_levels_poll", 200, 500, || {
            std::hint::black_box(take_levels());
        });
        let _ = l;
    }
}
