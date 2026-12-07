//! Taps: other parts of the app receive the encoded packets the engine
//! makes, without touching the instant replay.
//!
//! Two things live here, both generic (nothing here knows who listens):
//!
//! * **Taps.** A [`Tap`] gets a copy of every encoded packet: the replay's
//!   video, the sound (AAC-LC, raw frames) and the video of the extra
//!   output below. Packets are `Arc<[u8]>`, so a copy is a pointer copy.
//!   With no tap registered the cost is one relaxed atomic load per packet.
//! * **The extra output.** A second encode of the same composed picture
//!   (pointer and layers on it) at its own size, frame rate, bitrate, rate
//!   control and key-frame interval, on the capture thread's device. It is
//!   asked for with [`request_extra`] and runs until it is asked off. The
//!   replay's own encoder and settings are never changed by it. Its encoder
//!   is opened on a helper thread, never on the capture thread (the replay
//!   keeps every frame meanwhile), and only graphics card encoders of the
//!   asked codec are tried when `hardware_only` is set.
//!
//! **What the extra output shows while the replay is paused** (the safe
//! default; [`ExtraStatus::hidden`] says when it applies):
//! * *Privacy* ("Pause outside games", no game in front): a black picture
//!   and silence. The desktop never reaches a tap while the replay itself
//!   would not record it.
//! * *The resource guard's pause* (step 3): the picture goes on at half its
//!   frame rate (it already follows the guard's frame-rate step 1 with the
//!   capture), so the game gets the room the guard asked for.
//! * *The replay's memory pause*: no change (the extra output keeps nothing).
//!
//! If its encoder stops giving packets for 3 s of frames, the extra output
//! is closed and its state becomes [`ExtraState::Failed`] with a reason.
//!
//! Rules for a tap: `packet` and `format` run on the capture or the sound
//! thread. They must return at once (queue the packet, never block, never
//! do I/O) and must never panic (release builds abort on a panic). They
//! must never call [`add`] or drop a [`TapHandle`] (that waits for the
//! callback itself: a deadlock); debug builds check this.
//!
//! The extra output is one shared request (the last [`request_extra`]
//! wins): with more than one consumer, they must agree on one spec.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use serde::Serialize;

use super::recorder::{Codec, EncodedPacket, EncoderPreset, RateControl, VideoFormatHeader};

/// Which encoder a packet comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// The instant replay's video encoder.
    Replay,
    /// The extra output's video encoder ([`request_extra`]).
    Extra,
    /// The sound encoder (AAC-LC, [`AUDIO_SAMPLE_RATE`], [`AUDIO_CHANNELS`]).
    Audio,
}

/// The sound every tap receives: AAC-LC frames of 1024 samples, raw (no ADTS).
pub const AUDIO_SAMPLE_RATE: u32 = super::audio::SAMPLE_RATE;
pub const AUDIO_CHANNELS: u16 = 2;
pub const AUDIO_BITRATE: u32 = super::audio::AAC_BYTES_PER_SECOND * 8;

/// A receiver of encoded packets (see the module rules).
pub trait Tap: Send + Sync {
    /// `source`'s stream description changed (a new encoder, a rebuild, a
    /// new size). Comes before the first packet that uses it.
    fn format(&self, source: Source, header: &VideoFormatHeader);
    /// One encoded packet from `source`.
    fn packet(&self, source: Source, packet: &EncodedPacket);
}

struct Registry {
    next: u64,
    taps: Vec<(u64, Arc<dyn Tap>)>,
}

static TAPS: RwLock<Registry> = RwLock::new(Registry { next: 1, taps: Vec::new() });
static ANY: AtomicBool = AtomicBool::new(false);
static LAST_REPLAY: Mutex<Option<VideoFormatHeader>> = Mutex::new(None);
static LAST_EXTRA: Mutex<Option<VideoFormatHeader>> = Mutex::new(None);
/// Formats are told one at a time, in order: a tap being added gets the
/// current formats before any newer one (never a stale one after a new one).
static FORMATS: Mutex<()> = Mutex::new(());
/// The extra output is asked for (the sound is encoded for taps while the
/// replay is paused only then: "Same as the replay" pauses with it anyway).
static EXTRA_ON: AtomicBool = AtomicBool::new(false);
/// The replay is paused for privacy: taps get no desktop (black, silence).
static PRIVATE: AtomicBool = AtomicBool::new(false);

#[cfg(debug_assertions)]
thread_local! {
    static IN_CALLBACK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Marks the thread as inside a tap callback (debug builds only).
struct Calling;
impl Calling {
    #[inline]
    fn new() -> Self {
        #[cfg(debug_assertions)]
        IN_CALLBACK.with(|c| c.set(true));
        Calling
    }
}
impl Drop for Calling {
    #[inline]
    fn drop(&mut self) {
        #[cfg(debug_assertions)]
        IN_CALLBACK.with(|c| c.set(false));
    }
}
#[inline]
fn not_in_callback(what: &str) {
    #[cfg(debug_assertions)]
    IN_CALLBACK.with(|c| debug_assert!(!c.get(), "tap: {what} from inside a tap callback deadlocks"));
    let _ = what;
}

/// A registered tap; dropping it (or [`TapHandle::remove`]) unregisters it.
/// Never drop it from inside a tap callback.
pub struct TapHandle(u64);

impl TapHandle {
    pub fn remove(self) {}
}

impl Drop for TapHandle {
    fn drop(&mut self) {
        not_in_callback("dropping a TapHandle");
        let mut r = TAPS.write();
        r.taps.retain(|(id, _)| *id != self.0);
        ANY.store(!r.taps.is_empty(), Ordering::Release);
    }
}

/// Registers `tap`. It is told the current formats at once, so it can start
/// mid-stream (the next key frame is the first packet it can use). No lock
/// of this module is held while its `format` runs, and a format published
/// meanwhile reaches it after the current one, never before.
pub fn add(tap: Arc<dyn Tap>) -> TapHandle {
    not_in_callback("tap::add");
    let order = FORMATS.lock();
    let id = {
        let mut r = TAPS.write();
        let id = r.next;
        r.next += 1;
        r.taps.push((id, tap.clone()));
        ANY.store(true, Ordering::Release);
        id
    };
    let replay = LAST_REPLAY.lock().clone();
    let extra = LAST_EXTRA.lock().clone();
    {
        let _c = Calling::new();
        if let Some(h) = replay {
            tap.format(Source::Replay, &h);
        }
        if let Some(h) = extra {
            tap.format(Source::Extra, &h);
        }
    }
    drop(order);
    TapHandle(id)
}

/// Some tap is registered.
#[inline]
pub fn active() -> bool {
    ANY.load(Ordering::Relaxed)
}

/// The sound thread encodes for taps while the replay is paused: only for
/// the extra output (packets of the replay itself pause with it).
#[inline]
pub fn wants_audio() -> bool {
    active() && EXTRA_ON.load(Ordering::Relaxed)
}

/// The replay is paused for privacy now: the extra output is black and the
/// sound taps get is silence.
#[inline]
pub fn private() -> bool {
    PRIVATE.load(Ordering::Relaxed)
}

/// The engine's privacy pause started or ended.
pub(crate) fn set_private(on: bool) {
    PRIVATE.store(on, Ordering::Release);
}

/// The newest stream description of `source` (None before its first encoder).
pub fn last_format(source: Source) -> Option<VideoFormatHeader> {
    match source {
        Source::Replay => LAST_REPLAY.lock().clone(),
        Source::Extra => LAST_EXTRA.lock().clone(),
        Source::Audio => None,
    }
}

#[inline]
pub(crate) fn emit(source: Source, packet: &EncodedPacket) {
    if !active() {
        return;
    }
    let _c = Calling::new();
    for (_, t) in TAPS.read().taps.iter() {
        t.packet(source, packet);
    }
}

pub(crate) fn emit_format(source: Source, header: &VideoFormatHeader) {
    let _order = FORMATS.lock();
    match source {
        Source::Replay => *LAST_REPLAY.lock() = Some(header.clone()),
        Source::Extra => *LAST_EXTRA.lock() = Some(header.clone()),
        Source::Audio => {}
    }
    if !active() {
        return;
    }
    let taps: Vec<Arc<dyn Tap>> = TAPS.read().taps.iter().map(|(_, t)| t.clone()).collect();
    let _c = Calling::new();
    for t in taps {
        t.format(source, header);
    }
}

// ------------------------------------------------------------ extra output

/// What the extra output encodes. The picture is the replay's composed
/// picture, scaled down (never up) to fit `max_width` x `max_height` with its
/// aspect ratio kept.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraSpec {
    /// 0 = the picture's own width.
    pub max_width: u32,
    /// 0 = the picture's own height.
    pub max_height: u32,
    /// Frames per second (at most the replay's; 0 = the replay's).
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub rate_control: RateControl,
    /// Seconds between key frames (0.25-10).
    pub keyframe_seconds: f32,
    pub codec: Codec,
    pub preset: EncoderPreset,
    /// Refuse Windows' software encoder (the CPU would compete with the game).
    pub hardware_only: bool,
}

impl Default for ExtraSpec {
    fn default() -> Self {
        Self {
            max_width: 1920,
            max_height: 1080,
            fps: 60,
            bitrate_kbps: 6000,
            rate_control: RateControl::Cbr,
            keyframe_seconds: 2.0,
            codec: Codec::H264,
            preset: EncoderPreset::Auto,
            hardware_only: true,
        }
    }
}

/// The size the extra output encodes `src` at: fits the spec's box, keeps
/// the aspect ratio, never upscales, even numbers, at least 2x2.
pub fn fit_size(src: (u32, u32), max_w: u32, max_h: u32) -> (u32, u32) {
    let (sw, sh) = (src.0.max(2), src.1.max(2));
    let bw = if max_w == 0 { sw } else { max_w.min(sw) };
    let bh = if max_h == 0 { sh } else { max_h.min(sh) };
    // Scale by the tighter side.
    let (w, h) = if (bw as u64) * (sh as u64) <= (bh as u64) * (sw as u64) {
        (bw, ((sh as u64 * bw as u64) / sw as u64) as u32)
    } else {
        (((sw as u64 * bh as u64) / sh as u64) as u32, bh)
    };
    ((w & !1).max(2), (h & !1).max(2))
}

/// Where the extra output is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtraState {
    /// Not asked for.
    #[default]
    Off,
    /// Asked for; the capture thread opens it at its next frame (or when
    /// the engine runs again).
    Starting,
    Running,
    /// Could not be opened (`error` says why); asked again with a new request.
    Failed,
}

/// What the extra output does now (for health lines and measurements).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraStatus {
    /// The request this describes (0 = none yet).
    pub seq: u32,
    pub state: ExtraState,
    pub error: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// The encoder's name and whether it is a graphics card's.
    pub encoder: String,
    pub hardware: bool,
    /// Its bitrate right now (a live change keeps the encoder open).
    pub bitrate_kbps: u32,
    /// Frames it took, and frames it would not take (the encoder was busy:
    /// lost on our side, not the network's). Counted from the request, so a
    /// reopen after a rebuild keeps counting.
    pub frames: u64,
    pub refused: u64,
    /// Average GPU-side submit time per frame (colour convert + encoder
    /// submit and drain), microseconds, since the request.
    pub encode_us_avg: u32,
    /// The picture is black and the sound silent now: the replay is paused
    /// for privacy (no game in front, "Pause outside games").
    pub hidden: bool,
    /// The resource guard paused the replay: the picture runs at half its
    /// frame rate until the load drops.
    pub slowed: bool,
}

/// The lowest bitrate the extra output takes (encoders below this give
/// unusable pictures; a lower ask is raised to it).
pub const MIN_BITRATE_KBPS: u32 = 500;

pub(crate) struct ExtraShared {
    pub seq: AtomicU32,
    pub want: Mutex<Option<ExtraSpec>>,
    pub status: Mutex<ExtraStatus>,
    /// A new bitrate for the running encoder (0 = none waiting).
    pub bitrate: AtomicU32,
    pub force_key: AtomicBool,
    pub frames: AtomicU64,
    pub refused: AtomicU64,
    pub encode_ns: AtomicU64,
    pub slowed: AtomicBool,
}

pub(crate) static EXTRA: ExtraShared = ExtraShared {
    seq: AtomicU32::new(0),
    want: Mutex::new(None),
    status: Mutex::new(ExtraStatus {
        seq: 0,
        state: ExtraState::Off,
        error: None,
        width: 0,
        height: 0,
        fps: 0,
        encoder: String::new(),
        hardware: false,
        bitrate_kbps: 0,
        frames: 0,
        refused: 0,
        encode_us_avg: 0,
        hidden: false,
        slowed: false,
    }),
    bitrate: AtomicU32::new(0),
    force_key: AtomicBool::new(false),
    frames: AtomicU64::new(0),
    refused: AtomicU64::new(0),
    encode_ns: AtomicU64::new(0),
    slowed: AtomicBool::new(false),
};

/// Asks for the extra output (`None` = stop it). Returns the request's number.
pub fn request_extra(spec: Option<ExtraSpec>) -> u32 {
    let mut want = EXTRA.want.lock();
    let on = spec.is_some();
    *want = spec.map(|mut s| {
        s.bitrate_kbps = s.bitrate_kbps.max(MIN_BITRATE_KBPS);
        s
    });
    EXTRA.bitrate.store(0, Ordering::Release);
    EXTRA.frames.store(0, Ordering::Relaxed);
    EXTRA.refused.store(0, Ordering::Relaxed);
    EXTRA.encode_ns.store(0, Ordering::Relaxed);
    EXTRA.slowed.store(false, Ordering::Relaxed);
    EXTRA_ON.store(on, Ordering::Release);
    let seq = EXTRA.seq.fetch_add(1, Ordering::AcqRel) + 1;
    let mut st = EXTRA.status.lock();
    *st = ExtraStatus { seq, state: if on { ExtraState::Starting } else { ExtraState::Off }, ..Default::default() };
    if !on {
        *LAST_EXTRA.lock() = None;
    }
    seq
}

/// The extra output's state, counters and any error.
pub fn extra_status() -> ExtraStatus {
    let mut st = EXTRA.status.lock().clone();
    st.frames = EXTRA.frames.load(Ordering::Relaxed);
    st.refused = EXTRA.refused.load(Ordering::Relaxed);
    let n = st.frames.max(1);
    st.encode_us_avg = (EXTRA.encode_ns.load(Ordering::Relaxed) / n / 1000) as u32;
    let running = st.state == ExtraState::Running;
    st.hidden = running && private();
    st.slowed = running && EXTRA.slowed.load(Ordering::Relaxed);
    st
}

/// A new bitrate for the running extra encoder, taken at its next frame
/// without opening it again (CBR and VBR only). Also kept for a reopen.
/// Raised to [`MIN_BITRATE_KBPS`].
pub fn set_extra_bitrate(kbps: u32) {
    let kbps = kbps.max(MIN_BITRATE_KBPS);
    if let Some(s) = EXTRA.want.lock().as_mut() {
        s.bitrate_kbps = kbps;
    }
    EXTRA.bitrate.store(kbps, Ordering::Release);
}

/// The extra encoder's next frame is a key frame (a receiver that has to
/// start again, such as a reconnect).
pub fn force_extra_key() {
    EXTRA.force_key.store(true, Ordering::Release);
}

/// Called by the capture thread: the extra output for request `seq` runs.
/// Its format has been published already ([`emit_format`] first).
pub(crate) fn extra_opened(seq: u32, w: u32, h: u32, fps: u32, encoder: &str, hardware: bool, kbps: u32) {
    let mut st = EXTRA.status.lock();
    if st.seq == seq {
        *st = ExtraStatus {
            seq,
            state: ExtraState::Running,
            error: None,
            width: w,
            height: h,
            fps,
            encoder: encoder.to_string(),
            hardware,
            bitrate_kbps: kbps,
            ..Default::default()
        };
    }
}

// The simulator (headless-sim) never fails or retunes its extra output.
#[cfg_attr(feature = "headless-sim", allow(dead_code))]
pub(crate) fn extra_failed(seq: u32, error: String) {
    let mut st = EXTRA.status.lock();
    if st.seq == seq {
        st.state = ExtraState::Failed;
        st.error = Some(error);
    }
}

/// The running encoder took a new bitrate.
#[cfg_attr(feature = "headless-sim", allow(dead_code))]
pub(crate) fn extra_bitrate_now(kbps: u32) {
    EXTRA.status.lock().bitrate_kbps = kbps;
}

/// The engine stopped (or rebuilds): a running output waits to be opened
/// again; the request stays.
pub(crate) fn extra_closed() {
    let mut st = EXTRA.status.lock();
    if st.state == ExtraState::Running {
        st.state = ExtraState::Starting;
    }
}

/// The module's state is process-wide: tests that use it take turns, and
/// each counts only its own packets (other tests in the crate may emit).
#[cfg(test)]
pub(crate) static TEST_SERIAL: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    struct Count(u8, AtomicU64, Mutex<Vec<(Source, u32)>>);
    impl Tap for Count {
        fn format(&self, source: Source, h: &VideoFormatHeader) {
            if h.profile == self.0 as u32 {
                self.2.lock().push((source, h.width));
            }
        }
        fn packet(&self, _source: Source, p: &EncodedPacket) {
            if p.data.first() == Some(&self.0) {
                self.1.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn pkt(mark: u8) -> EncodedPacket {
        EncodedPacket {
            track: super::super::recorder::TrackKind::Video,
            data: Arc::from(vec![mark, 2, 3].into_boxed_slice()),
            pts_hns: 0,
            duration_hns: 1,
            keyframe: true,
            generation: 1, atrack: 0,
        }
    }

    fn header(mark: u8, width: u32) -> VideoFormatHeader {
        VideoFormatHeader { width, profile: mark as u32, ..Default::default() }
    }

    #[test]
    fn taps_get_packets_and_the_current_format_and_leave_when_dropped() {
        let _s = TEST_SERIAL.lock();
        emit_format(Source::Replay, &header(201, 640));
        let t = Arc::new(Count(201, AtomicU64::new(0), Mutex::new(Vec::new())));
        let h = add(t.clone());
        assert!(active());
        assert_eq!(t.2.lock().first(), Some(&(Source::Replay, 640)), "told the format at once");
        emit(Source::Replay, &pkt(201));
        emit(Source::Audio, &pkt(201));
        assert_eq!(t.1.load(Ordering::Relaxed), 2);
        drop(h);
        emit(Source::Replay, &pkt(201));
        assert_eq!(t.1.load(Ordering::Relaxed), 2, "a removed tap gets nothing");
    }

    /// A tap being added while the capture thread publishes new formats
    /// ends on the newest one (never a stale one told after a newer one).
    #[test]
    fn a_tap_added_during_format_changes_ends_on_the_newest() {
        let _s = TEST_SERIAL.lock();
        for round in 0..20u32 {
            emit_format(Source::Replay, &header(202, 1));
            let stop = Arc::new(AtomicBool::new(false));
            let pub_stop = stop.clone();
            let publisher = std::thread::spawn(move || {
                let mut w = 2;
                while !pub_stop.load(Ordering::Acquire) {
                    emit_format(Source::Replay, &header(202, w));
                    w += 1;
                }
                emit_format(Source::Replay, &header(202, 1_000_000));
            });
            let t = Arc::new(Count(202, AtomicU64::new(0), Mutex::new(Vec::new())));
            let h = add(t.clone());
            stop.store(true, Ordering::Release);
            publisher.join().unwrap();
            let seen = t.2.lock().clone();
            assert_eq!(seen.last().map(|s| s.1), Some(1_000_000), "round {round}: {seen:?}");
            assert!(seen.windows(2).all(|w| w[0].1 < w[1].1), "round {round}: in order {seen:?}");
            drop(h);
        }
    }

    #[test]
    fn sound_while_paused_only_for_the_extra_output_and_its_floor() {
        let _s = TEST_SERIAL.lock();
        let t = Arc::new(Count(203, AtomicU64::new(0), Mutex::new(Vec::new())));
        let h = add(t);
        request_extra(None);
        assert!(!wants_audio(), "Same as the replay pauses with the replay: no sound is encoded for it");
        let seq = request_extra(Some(ExtraSpec { bitrate_kbps: 200, ..ExtraSpec::default() }));
        assert!(wants_audio());
        assert_eq!(EXTRA.want.lock().as_ref().unwrap().bitrate_kbps, MIN_BITRATE_KBPS);
        set_extra_bitrate(300);
        assert_eq!(EXTRA.bitrate.load(Ordering::Relaxed), MIN_BITRATE_KBPS, "the floor the encoder really takes");
        // A reopen (rebuild) keeps the request's counters.
        EXTRA.refused.store(7, Ordering::Relaxed);
        extra_opened(seq, 1280, 720, 60, "Test", true, 6000);
        assert_eq!(extra_status().refused, 7);
        set_private(true);
        assert!(extra_status().hidden);
        set_private(false);
        request_extra(None);
        assert!(!wants_audio());
        drop(h);
    }

    #[test]
    fn fit_keeps_aspect_never_upscales_and_stays_even() {
        assert_eq!(fit_size((2560, 1440), 1920, 1080), (1920, 1080));
        assert_eq!(fit_size((3440, 1440), 1920, 1080), (1920, 802));
        assert_eq!(fit_size((1280, 720), 1920, 1080), (1280, 720));
        assert_eq!(fit_size((1920, 1200), 1920, 1080), (1728, 1080));
        assert_eq!(fit_size((1001, 777), 0, 0), (1000, 776));
        assert_eq!(fit_size((1080, 1920), 1920, 1080), (606, 1080));
    }

    #[test]
    fn a_request_starts_fresh_and_off_clears_the_format() {
        let _s = TEST_SERIAL.lock();
        let seq = request_extra(Some(ExtraSpec::default()));
        assert_eq!(extra_status().state, ExtraState::Starting);
        extra_opened(seq, 1280, 720, 60, "Test", true, 6000);
        assert_eq!(extra_status().state, ExtraState::Running);
        extra_failed(seq - 1, "old request".into());
        assert_eq!(extra_status().state, ExtraState::Running, "an older request never overwrites a newer one");
        set_extra_bitrate(4000);
        assert_eq!(EXTRA.want.lock().as_ref().unwrap().bitrate_kbps, 4000, "kept for a reopen");
        request_extra(None);
        assert_eq!(extra_status().state, ExtraState::Off);
        assert!(last_format(Source::Extra).is_none());
    }
}
