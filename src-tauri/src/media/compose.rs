//! Timeline render for the Editor panel: picture tracks (clips and still
//! images, each placed with its crop, quarter turn, flip, size and position),
//! blur/pixelate boxes, overlays on top (images and text, which the window
//! rasterises to PNG), and any number of audio pieces (clip sound, music,
//! voice-overs) mixed together with pan, EQ and a noise gate. Uses only Media
//! Foundation for decoding and encoding, like `shrink`, so the app stays small.
//!
//! Frames are produced at a constant rate: for each output frame every
//! picture active at that moment is drawn bottom track first onto a black
//! NV12 canvas (`compose_px`), the boxes are blurred or pixelated, overlays
//! are blended on top, and the frame goes to the H.264 encoder. Audio is
//! mixed into 48 kHz stereo a short window at a time (`MixStream`), as the
//! encoder needs it, so a long project never holds its whole sound in RAM.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::compose_fx::{self, Stretch};
use super::compose_px::{self, CropF, Pose};
use super::recorder::{RecorderError, RResult, HNS_PER_SECOND};

/// The loudest a sound piece can be made (800 %).
pub const MAX_VOLUME: f32 = 8.0;
/// Output audio format.
pub const MIX_RATE: u32 = 48_000;
/// Longest project the mixer takes.
pub const MAX_SECONDS: f64 = 3.0 * 3600.0;
/// Fastest clip speed (source seconds per timeline second).
pub const MAX_RATE: f64 = 16.0;

/// What fills the frame where no picture covers it.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Background {
    Black,
    /// The bottom picture, filling the frame, blurred and dimmed (the 9:16 look).
    Blur,
    Color {
        #[serde(default)]
        rgb: [u8; 3],
    },
}

/// The picture bitrate of a re-encode, as a share of the clean source-like rate.
pub fn quality_factor(q: Option<&str>) -> f64 {
    match q {
        Some("balanced") => 0.6,
        Some("small") => 0.35,
        _ => 1.0,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// Picture pieces of every video track (`z` orders the tracks).
    pub video: Vec<VideoItem>,
    #[serde(default)]
    pub overlays: Vec<Overlay>,
    /// Blur / pixelate boxes, applied after the pictures, under overlays.
    #[serde(default)]
    pub regions: Vec<Region>,
    /// Every sound: clip sound of picture clips and separate audio.
    #[serde(default)]
    pub audio: Vec<AudioItem>,
    /// Aim for this file size (MB) instead of full quality.
    #[serde(default)]
    pub target_mb: Option<f64>,
    /// Around pictures that leave part of the frame empty (unset = black).
    #[serde(default)]
    pub bg: Option<Background>,
    /// "high" (default), "balanced" or "small": the bitrate when no size is aimed at.
    #[serde(default)]
    pub quality: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoItem {
    /// A video file (its picture), or None for a still image.
    #[serde(default)]
    pub path: Option<PathBuf>,
    /// Still image: PNG data URL (placed like a video of that size).
    #[serde(default)]
    pub png: Option<String>,
    /// Where it sits on the timeline, seconds.
    pub start: f64,
    pub duration: f64,
    /// Where in the source file it starts, seconds.
    #[serde(default)]
    pub src_in: f64,
    /// Track order: 0 = bottom, higher is drawn on top.
    #[serde(default)]
    pub z: i32,
    /// Part of the source shown, as fractions.
    #[serde(default)]
    pub crop: Option<CropF>,
    #[serde(default)]
    pub flip_h: bool,
    #[serde(default)]
    pub flip_v: bool,
    /// Clockwise quarter turn: 0, 90, 180, 270.
    #[serde(default)]
    pub rot90: f64,
    /// 1 = fit the frame (cover with `fill`).
    #[serde(default = "one64")]
    pub scale: f64,
    /// The shown height factor when the picture is stretched on its own (unset = the same as `scale`).
    #[serde(default)]
    pub scale_y: Option<f64>,
    /// A free turn in degrees, clockwise, on top of the quarter turn.
    #[serde(default)]
    pub angle: f64,
    /// Centre, as fractions of the frame.
    #[serde(default = "half")]
    pub cx: f64,
    #[serde(default = "half")]
    pub cy: f64,
    #[serde(default)]
    pub fill: bool,
    /// Source seconds per timeline second (clip speed); 0 holds one frame.
    #[serde(default = "one64")]
    pub rate: f64,
    /// The picture fades in from (out to) what is under it, seconds.
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    /// Shown this many seconds before `start`, fading in over what is under
    /// it (a dissolve from the clip before it).
    #[serde(default)]
    pub xfade: f64,
}

impl VideoItem {
    /// The clip speed, kept to 0..=MAX_RATE (1 when it is not a number).
    pub fn speed(&self) -> f64 {
        if self.rate.is_finite() && self.rate >= 0.0 {
            self.rate.min(MAX_RATE)
        } else {
            1.0
        }
    }

    /// Seconds it shows before its start (the dissolve), never before 0.
    pub fn lead(&self) -> f64 {
        if self.xfade.is_finite() {
            self.xfade.clamp(0.0, self.start.max(0.0)).min(10.0)
        } else {
            0.0
        }
    }

    /// The source time shown at timeline time `t` (the first frame before it starts).
    pub fn src_at(&self, t: f64) -> f64 {
        (self.src_in + (t - self.start).max(0.0) * self.speed()).max(0.0)
    }

    /// How much of it shows at `t`: the dissolve in, then the fades. 0..1.
    pub fn alpha(&self, t: f64) -> f32 {
        let off = t - self.start;
        let lead = self.lead();
        let mut a = if off < 0.0 { if lead > 0.0 { ((off + lead) / lead).clamp(0.0, 1.0) } else { 0.0 } } else { 1.0 };
        let fin = |v: f64| if v.is_finite() && v > 0.0 { v } else { 0.0 };
        let (fi, fo) = (fin(self.fade_in), fin(self.fade_out));
        if fi > 0.0 && off >= 0.0 && off < fi {
            a *= off / fi;
        }
        let left = self.duration - off;
        if fo > 0.0 && left < fo {
            a *= (left / fo).max(0.0);
        }
        a.clamp(0.0, 1.0) as f32
    }

    pub fn pose(&self) -> Pose {
        let fin = |v: f64, d: f64| if v.is_finite() { v } else { d };
        let scale_x = if self.scale.is_finite() && self.scale > 0.0 { self.scale.clamp(0.01, 50.0) } else { 1.0 };
        Pose {
            crop: self.crop.and_then(|c| {
                let x = fin(c.x, 0.0).clamp(0.0, 1.0);
                let y = fin(c.y, 0.0).clamp(0.0, 1.0);
                let w = fin(c.w, 1.0).clamp(0.0, 1.0 - x);
                let h = fin(c.h, 1.0).clamp(0.0, 1.0 - y);
                (w > 1e-4 && h > 1e-4).then_some(CropF { x, y, w, h })
            }),
            rot90: compose_px::norm_rot(fin(self.rot90, 0.0)),
            flip_h: self.flip_h,
            flip_v: self.flip_v,
            scale: scale_x,
            scale_y: self
                .scale_y
                .filter(|v| v.is_finite() && *v > 0.0)
                .map_or(scale_x, |v| v.clamp(0.01, 50.0)),
            angle: if self.angle.is_finite() { self.angle % 360.0 } else { 0.0 },
            cx: fin(self.cx, 0.5),
            cy: fin(self.cy, 0.5),
            fill: self.fill,
        }
    }

    pub fn active(&self, t: f64) -> bool {
        t >= self.start - self.lead() && t < self.start + self.duration
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overlay {
    /// PNG data URL at its exact pixel size in the output.
    pub png: String,
    pub start: f64,
    pub duration: f64,
    /// Top-left corner, as fractions of the output frame.
    pub x: f32,
    pub y: f32,
    #[serde(default = "one")]
    pub opacity: f32,
    /// The PNG was drawn for a frame this many times smaller (an export at
    /// another size than the edit): it is resized by this much.
    #[serde(default = "one64")]
    pub scale: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RegionKind {
    Pixelate,
    Blur,
}

/// A box (fractions of the frame) blurred or pixelated for a while.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Region {
    pub kind: RegionKind,
    pub start: f64,
    pub duration: f64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Pixelate: block size; blur: radius. Output pixels.
    #[serde(default = "sixteen")]
    pub strength: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioItem {
    pub path: PathBuf,
    pub start: f64,
    pub duration: f64,
    #[serde(default)]
    pub src_in: f64,
    /// Linear, up to [`MAX_VOLUME`] (8 = +18 dB, the viewer's 800 %; the mix's limiter keeps it clean).
    #[serde(default = "one")]
    pub volume: f32,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    /// -1 (left) .. 1 (right).
    #[serde(default)]
    pub pan: f32,
    /// Low shelf 200 Hz, peaking 1 kHz, high shelf 5 kHz, in dB.
    #[serde(default)]
    pub eq: [f32; 3],
    /// Noise gate threshold, dBFS (None = off).
    #[serde(default)]
    pub gate: Option<f32>,
    /// Clip speed (source seconds per timeline second).
    #[serde(default = "one64")]
    pub rate: f64,
    /// At another speed the pitch follows it (otherwise it is kept).
    #[serde(default)]
    pub pitch: bool,
    /// Which of the file's sound tracks play, each at its own level (empty: the first track,
    /// a Lastshot clip's mix, as every player plays it). A clip without its voice chat is
    /// its game and mic tracks here.
    #[serde(default)]
    pub tracks: Vec<TrackPick>,
}

/// One of a file's sound tracks in a piece: `n` counts the file's sound tracks from 0, in the
/// file's own order (a Lastshot clip: 0 the mix, then the game, voice chat, other apps, mic).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPick {
    pub n: u32,
    /// Linear, 0..2 (1 = as recorded).
    #[serde(default = "one")]
    pub vol: f32,
}

impl AudioItem {
    /// The clip speed, 1 when it is not a sensible number (a held frame has no sound).
    pub fn speed(&self) -> f64 {
        if self.rate.is_finite() && self.rate > 0.0 {
            self.rate.clamp(0.05, MAX_RATE)
        } else {
            1.0
        }
    }
}

fn one() -> f32 {
    1.0
}
fn one64() -> f64 {
    1.0
}
fn half() -> f64 {
    0.5
}
fn sixteen() -> f64 {
    16.0
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderResult {
    pub path: String,
    pub size_bytes: u64,
    pub duration_seconds: f64,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub elapsed_ms: f64,
    pub video_kbps: u32,
}

/// What a file is, for adding it to the timeline.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    /// "video" or "audio"
    pub kind: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
    /// Frames per second (videos only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
}

impl Project {
    /// Length of the result: the end of the last piece of any kind (gaps
    /// and a tail without pictures are black).
    pub fn duration(&self) -> f64 {
        let v = self.video.iter().map(|v| v.start + v.duration).fold(0.0, f64::max);
        let o = self.overlays.iter().map(|v| v.start + v.duration).fold(0.0, f64::max);
        let r = self.regions.iter().map(|v| v.start + v.duration).fold(0.0, f64::max);
        let a = self.audio.iter().map(|v| v.start + v.duration).fold(0.0, f64::max);
        v.max(o).max(r).max(a)
    }

    /// Checks sizes and lengths, and drops empty pieces.
    pub fn validate(&mut self) -> RResult<()> {
        let bad = |m: &str| Err(RecorderError::Other(m.to_string()));
        if self.width < 16 || self.height < 16 || self.width > 7680 || self.height > 4320 {
            return bad("The output size is not valid.");
        }
        self.width &= !1;
        self.height &= !1;
        self.fps = self.fps.clamp(1, 120);
        let ok = |s: f64, d: f64| s.is_finite() && d.is_finite() && d > 0.01;
        self.video.retain(|v| ok(v.start, v.duration));
        self.overlays.retain(|v| ok(v.start, v.duration));
        self.regions.retain(|v| ok(v.start, v.duration) && v.w > 0.0 && v.h > 0.0);
        for r in &mut self.regions {
            r.strength = compose_px::strength(r.strength);
        }
        self.audio.retain(|v| ok(v.start, v.duration));
        let d = self.duration();
        if d < 0.1 {
            return bad("The timeline is empty.");
        }
        if d > MAX_SECONDS {
            return bad("The timeline is longer than 3 hours.");
        }
        for v in &self.video {
            if v.path.is_none() && v.png.is_none() {
                return bad("A piece on the video track has no picture.");
            }
        }
        Ok(())
    }

    /// Picture pieces in drawing order: bottom track first, then by start
    /// (a clip dissolving in lies over the one before it), then list order.
    pub fn draw_order(&self) -> Vec<usize> {
        let mut order: Vec<usize> = (0..self.video.len()).collect();
        order.sort_by(|&a, &b| {
            let (x, y) = (&self.video[a], &self.video[b]);
            x.z.cmp(&y.z).then(x.start.total_cmp(&y.start)).then(a.cmp(&b))
        });
        order
    }
}

// ------------------------------------------------------------------ pictures

/// Decodes a `data:image/png;base64,...` URL to RGBA.
pub fn decode_png(data_url: &str) -> RResult<image::RgbaImage> {
    use base64::Engine;
    let b64 = data_url.split_once(',').map(|(_, b)| b).unwrap_or(data_url);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| RecorderError::Other(format!("picture data: {e}")))?;
    let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .map_err(|e| RecorderError::Other(format!("picture: {e}")))?;
    Ok(img.to_rgba8())
}

/// BT.709, limited range (what H.264 game footage uses).
#[inline]
pub(crate) fn yuv(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    (
        16.0 + 0.1826 * r + 0.6142 * g + 0.0620 * b,
        128.0 - 0.1006 * r - 0.3386 * g + 0.4392 * b,
        128.0 + 0.4392 * r - 0.3989 * g - 0.0403 * b,
    )
}

/// An overlay picture in NV12 terms: luma + alpha per pixel, chroma + alpha
/// per 2x2 block, placed at an even position.
pub struct Layer {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
    pub luma: Vec<u8>,
    pub alpha: Vec<u8>,
    /// Interleaved U, V per 2x2 block.
    pub chroma: Vec<u8>,
    pub calpha: Vec<u8>,
}

impl Layer {
    /// `x, y`: top-left in output pixels. The picture is clipped to the frame.
    pub fn from_rgba(img: &image::RgbaImage, x: i64, y: i64, opacity: f32, fw: usize, fh: usize) -> Option<Layer> {
        let x0 = (x.max(0) as usize) & !1;
        let y0 = (y.max(0) as usize) & !1;
        let skip_x = (x0 as i64 - x).max(0) as usize;
        let skip_y = (y0 as i64 - y).max(0) as usize;
        let iw = img.width() as usize;
        let ih = img.height() as usize;
        let w = iw.saturating_sub(skip_x).min(fw.saturating_sub(x0)) & !1;
        let h = ih.saturating_sub(skip_y).min(fh.saturating_sub(y0)) & !1;
        if w == 0 || h == 0 {
            return None;
        }
        let op = opacity.clamp(0.0, 1.0);
        let mut luma = vec![0u8; w * h];
        let mut alpha = vec![0u8; w * h];
        let mut chroma = vec![0u8; w * h / 2];
        let mut calpha = vec![0u8; w * h / 4];
        let raw = img.as_raw();
        for r in 0..h {
            for c in 0..w {
                let i = ((r + skip_y) * iw + (c + skip_x)) * 4;
                let (yy, _, _) = yuv(raw[i] as f32, raw[i + 1] as f32, raw[i + 2] as f32);
                luma[r * w + c] = yy.round().clamp(0.0, 255.0) as u8;
                alpha[r * w + c] = (raw[i + 3] as f32 * op).round() as u8;
            }
        }
        for r in 0..h / 2 {
            for c in 0..w / 2 {
                let (mut su, mut sv, mut sa, mut wsum) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                for (dy, dx) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                    let i = ((r * 2 + dy + skip_y) * iw + (c * 2 + dx + skip_x)) * 4;
                    let a = raw[i + 3] as f32;
                    let (_, u, v) = yuv(raw[i] as f32, raw[i + 1] as f32, raw[i + 2] as f32);
                    su += u * a;
                    sv += v * a;
                    sa += a;
                    wsum += 1.0;
                }
                let k = r * (w / 2) + c;
                if sa > 0.0 {
                    chroma[k * 2] = (su / sa).round().clamp(0.0, 255.0) as u8;
                    chroma[k * 2 + 1] = (sv / sa).round().clamp(0.0, 255.0) as u8;
                } else {
                    chroma[k * 2] = 128;
                    chroma[k * 2 + 1] = 128;
                }
                calpha[k] = (sa / wsum * op).round() as u8;
            }
        }
        Some(Layer { x: x0, y: y0, w, h, luma, alpha, chroma, calpha })
    }

    /// Blends onto an NV12 frame `fw x fh` (stride = width).
    pub fn blend(&self, frame: &mut [u8], fw: usize, fh: usize) {
        let mix = |dst: &mut u8, src: u8, a: u8| {
            if a == 255 {
                *dst = src;
            } else if a > 0 {
                let a = a as u32;
                *dst = ((src as u32 * a + *dst as u32 * (255 - a) + 127) / 255) as u8;
            }
        };
        for r in 0..self.h {
            let row = (self.y + r) * fw + self.x;
            for c in 0..self.w {
                mix(&mut frame[row + c], self.luma[r * self.w + c], self.alpha[r * self.w + c]);
            }
        }
        let uv0 = fw * fh;
        for r in 0..self.h / 2 {
            let row = uv0 + (self.y / 2 + r) * fw + self.x;
            for c in 0..self.w / 2 {
                let k = r * (self.w / 2) + c;
                let a = self.calpha[k];
                mix(&mut frame[row + c * 2], self.chroma[k * 2], a);
                mix(&mut frame[row + c * 2 + 1], self.chroma[k * 2 + 1], a);
            }
        }
    }
}

/// A full `fw x fh` NV12 frame from an RGBA picture of that size.
pub fn rgba_to_nv12(img: &image::RgbaImage, fw: usize, fh: usize) -> Vec<u8> {
    let mut frame = black_frame(fw, fh);
    if let Some(l) = Layer::from_rgba(img, 0, 0, 1.0, fw, fh) {
        l.blend(&mut frame, fw, fh);
    }
    frame
}

pub fn black_frame(fw: usize, fh: usize) -> Vec<u8> {
    let mut f = vec![16u8; fw * fh * 3 / 2];
    f[fw * fh..].fill(128);
    f
}

/// Biggest even size with the source's shape that fits in `w x h`.
pub fn fit(src_w: u32, src_h: u32, w: u32, h: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (w, h);
    }
    let s = (w as f64 / src_w as f64).min(h as f64 / src_h as f64);
    let fw = ((src_w as f64 * s).round() as u32).min(w).max(2) & !1;
    let fh = ((src_h as f64 * s).round() as u32).min(h).max(2) & !1;
    (fw, fh)
}

// ------------------------------------------------------------------ audio

/// A window of the mix: interleaved stereo f32.
pub struct Mix {
    pub samples: Vec<f32>,
}

impl Mix {
    /// 16-bit PCM bytes of frames `from..to` of this window, soft-limited.
    pub fn pcm16(&self, from: usize, to: usize) -> Vec<u8> {
        let to = to.min(self.samples.len() / 2);
        let from = from.min(to);
        let mut out = Vec::with_capacity((to - from) * 4);
        for s in &self.samples[from * 2..to * 2] {
            let v = s.clamp(-1.0, 1.0);
            out.extend_from_slice(&((v * 32767.0) as i16).to_le_bytes());
        }
        out
    }

    pub fn frames(&self) -> usize {
        self.samples.len() / 2
    }
}

/// One sound piece, decoded as the mix needs it: stereo frames at
/// `MIX_RATE` with pan, EQ and gate applied, cut to the piece's length.
/// `Ok(None)` at its end.
pub trait PieceSource {
    fn next(&mut self) -> RResult<Option<Vec<[f32; 2]>>>;
}

/// Opens a piece's decoder (when the mix reaches the piece).
pub type OpenPiece<'a> = Box<dyn FnMut(&AudioItem) -> RResult<Box<dyn PieceSource>> + 'a>;

struct Live {
    item: AudioItem,
    src: Box<dyn PieceSource>,
    /// Timeline frame of the piece's first frame.
    first: usize,
    /// Decoded frames not used yet; `buf[0]` is piece frame `buf_at`.
    buf: Vec<[f32; 2]>,
    buf_at: usize,
    done: bool,
}

/// The timeline's sound, mixed a window at a time: only the pieces playing
/// in the window are open, each with a small buffer, so memory stays flat
/// however long the project is.
pub struct MixStream<'a> {
    items: Vec<AudioItem>,
    open: OpenPiece<'a>,
    live: Vec<Live>,
    next_item: usize,
    pos: usize,
    total: usize,
    /// The limiter's peak follower (see [`limit`]).
    env: f32,
}

/// The mix never goes past -1 dBFS: a peak limiter (instant attack, 150 ms
/// release, both channels together) turns loud moments down instead of
/// clipping them, so a clip boosted up to 8x keeps clean shots and voices.
/// Below the line nothing changes.
const LIMIT: f32 = 0.891;
const LIMIT_RELEASE_S: f32 = 0.15;

impl<'a> MixStream<'a> {
    pub fn new(items: &[AudioItem], seconds: f64, open: OpenPiece<'a>) -> MixStream<'a> {
        let mut items = items.to_vec();
        items.sort_by(|a, b| a.start.total_cmp(&b.start));
        MixStream { items, open, live: Vec::new(), next_item: 0, pos: 0, total: (seconds * MIX_RATE as f64).ceil() as usize, env: 0.0 }
    }

    /// Frames in the whole mix.
    pub fn frames(&self) -> usize {
        self.total
    }

    /// Frames handed out so far.
    pub fn pos(&self) -> usize {
        self.pos
    }

    /// The next frames, up to timeline frame `to`.
    pub fn take(&mut self, to: usize) -> RResult<Mix> {
        let to = to.min(self.total).max(self.pos);
        let (from, n) = (self.pos, to - self.pos);
        let mut out = vec![0.0f32; n * 2];
        let frame_of = |s: f64| (s.max(0.0) * MIX_RATE as f64).round() as usize;
        while self.next_item < self.items.len() && frame_of(self.items[self.next_item].start) < to {
            let item = self.items[self.next_item].clone();
            self.next_item += 1;
            let src = (self.open)(&item)
                .map_err(|e| RecorderError::Other(format!("Sound of {}: {e}", item.path.display())))?;
            self.live.push(Live { first: frame_of(item.start), item, src, buf: Vec::new(), buf_at: 0, done: false });
        }
        for l in &mut self.live {
            // Piece frames this window covers.
            let k0 = from.saturating_sub(l.first);
            let k1 = to.saturating_sub(l.first);
            while !l.done && l.buf_at + l.buf.len() < k1 {
                match l.src.next().map_err(|e| RecorderError::Other(format!("Sound of {}: {e}", l.item.path.display())))? {
                    Some(f) => l.buf.extend_from_slice(&f),
                    None => l.done = true,
                }
            }
            for k in k0.max(l.buf_at)..k1.min(l.buf_at + l.buf.len()) {
                let f = l.buf[k - l.buf_at];
                let g = gain(&l.item, k as f64 / MIX_RATE as f64);
                let i = (l.first + k - from) * 2;
                out[i] += f[0] * g;
                out[i + 1] += f[1] * g;
            }
            let used = k1.saturating_sub(l.buf_at).min(l.buf.len());
            l.buf.drain(..used);
            l.buf_at += used;
        }
        self.live.retain(|l| !(l.done && l.buf.is_empty()));
        limit(&mut out, &mut self.env);
        self.pos = to;
        Ok(Mix { samples: out })
    }
}

/// The peak limiter over interleaved stereo `out`; `env` carries on between windows.
pub fn limit(out: &mut [f32], env: &mut f32) {
    let release = (-1.0 / (LIMIT_RELEASE_S * MIX_RATE as f32)).exp();
    for fr in out.chunks_exact_mut(2) {
        let peak = fr[0].abs().max(fr[1].abs());
        *env = if peak > *env { peak } else { *env * release };
        if *env > LIMIT {
            let g = LIMIT / *env;
            fr[0] *= g;
            fr[1] *= g;
        }
    }
}

/// Volume at `t` seconds into an audio piece, with fade in/out.
pub fn gain(item: &AudioItem, t: f64) -> f32 {
    let mut g = item.volume.clamp(0.0, MAX_VOLUME);
    if item.fade_in > 0.0 && t < item.fade_in {
        g *= (t / item.fade_in).clamp(0.0, 1.0) as f32;
    }
    let left = item.duration - t;
    if item.fade_out > 0.0 && left < item.fade_out {
        g *= (left / item.fade_out).clamp(0.0, 1.0) as f32;
    }
    g
}

/// Streaming linear resampler to `MIX_RATE` stereo.
pub struct Resampler {
    step: f64,
    pos: f64,
    pending: Vec<[f32; 2]>,
}

impl Resampler {
    pub fn new(in_rate: u32) -> Resampler {
        Resampler { step: in_rate.max(1) as f64 / MIX_RATE as f64, pos: 0.0, pending: Vec::new() }
    }

    /// Feeds input frames, returns the output frames ready so far.
    pub fn push(&mut self, input: &[[f32; 2]]) -> Vec<[f32; 2]> {
        self.pending.extend_from_slice(input);
        let mut out = Vec::new();
        while self.pos + 1.0 < self.pending.len() as f64 {
            let i = self.pos as usize;
            let f = (self.pos - i as f64) as f32;
            let (a, b) = (self.pending[i], self.pending[i + 1]);
            out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
            self.pos += self.step;
        }
        let used = (self.pos as usize).min(self.pending.len().saturating_sub(1));
        self.pending.drain(..used);
        self.pos -= used as f64;
        out
    }
}

/// 16-bit interleaved PCM with `ch` channels to stereo frames.
pub fn to_stereo(bytes: &[u8], ch: usize) -> Vec<[f32; 2]> {
    let ch = ch.max(1);
    let n = bytes.len() / 2 / ch;
    let s = |i: usize| i16::from_le_bytes([bytes[i * 2], bytes[i * 2 + 1]]) as f32 / 32768.0;
    (0..n)
        .map(|f| {
            let l = s(f * ch);
            let r = if ch > 1 { s(f * ch + 1) } else { l };
            [l, r]
        })
        .collect()
}

pub fn render(project: &Project, dest: &Path, progress: &mut dyn FnMut(f32)) -> RResult<RenderResult> {
    let mut p = project.clone();
    p.validate()?;
    let t0 = std::time::Instant::now();
    let video_bps = imp::render(&p, dest, progress)?;
    progress(1.0);
    Ok(RenderResult {
        path: dest.to_string_lossy().to_string(),
        size_bytes: std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0),
        duration_seconds: p.duration(),
        width: p.width,
        height: p.height,
        fps: p.fps,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        video_kbps: video_bps / 1000,
    })
}

pub fn media_info(path: &Path) -> RResult<MediaInfo> {
    imp::media_info(path)
}

/// Waveform of a file's sound: `(buckets per second, peak 0-255 each)`.
/// Empty for files without sound.
pub fn audio_peaks(path: &Path) -> RResult<(f64, Vec<u8>)> {
    imp::audio_peaks(path, &|| false).map(|(r, p, _)| (r, p))
}

/// The same, stopping (with an error) as soon as `stop` says so: a viewer
/// that moved on or closed does not keep a whole-file decode going.
pub fn audio_peaks_until(path: &Path, stop: &dyn Fn() -> bool) -> RResult<(f64, Vec<u8>)> {
    imp::audio_peaks(path, stop).map(|(r, p, _)| (r, p))
}

/// Peaks and loudness (RMS) per bucket from one decode: `(rate, peaks, rms)`.
pub fn audio_wave_until(path: &Path, stop: &dyn Fn() -> bool) -> RResult<(f64, Vec<u8>, Vec<u8>)> {
    imp::audio_peaks(path, stop)
}

/// The wave of a file streamed in chunks by `workers` readers: see `imp::wave_stream`. Returns the
/// bucket rate (0: no sound).
pub fn wave_stream(
    path: &Path,
    workers: usize,
    bg: bool,
    hint: Option<f64>,
    front: &(dyn Fn() -> Option<f64> + Sync),
    stop: &(dyn Fn() -> bool + Sync),
    on_start: &(dyn Fn(f64, usize) + Sync),
    emit: &(dyn Fn(usize, &[u8], &[u8]) + Sync),
) -> RResult<f64> {
    imp::wave_stream(path, workers, bg, hint, front, stop, on_start, emit)
}

/// PNG data URLs of the frames at `times` (source seconds), `height` px
/// tall; "" where a frame could not be read.
pub fn video_thumbs(path: &Path, times: &[f64], height: u32) -> RResult<Vec<String>> {
    imp::video_thumbs(path, times, height)
}

/// Sound export formats this PC can write.
pub fn audio_formats() -> Vec<String> {
    let mut v = vec!["wav".to_string(), "m4a".to_string()];
    if imp::mp3_available() {
        v.push("mp3".into());
    }
    v
}

/// Mixes `items` (with pan, EQ, gate, fades, volume) over `duration`
/// seconds and writes `dest`: `.wav` (16-bit 48 kHz stereo), `.m4a` (AAC),
/// or `.mp3` when Windows has an MP3 encoder.
pub fn export_audio(items: &[AudioItem], duration: f64, dest: &Path, progress: &mut dyn FnMut(f32)) -> RResult<()> {
    let bad = |m: String| Err(RecorderError::Other(m));
    if !duration.is_finite() || duration < 0.05 {
        return bad("There is no sound to export.".into());
    }
    if duration > MAX_SECONDS {
        return bad("The sound is longer than 3 hours.".into());
    }
    let ext = dest.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !matches!(ext.as_str(), "wav" | "m4a" | "mp3") {
        return bad(format!("Lastshot cannot write .{ext} sound files (use wav, m4a or mp3)."));
    }
    let items: Vec<AudioItem> =
        items.iter().filter(|a| a.duration.is_finite() && a.start.is_finite() && a.duration > 0.01).cloned().collect();
    // Written next to the target under a temp name (same extension: the
    // encoder picks its container from it) and renamed when it is whole, so a
    // failure, a cancel or a kill never leaves a cut-off file where the sound
    // should be, and an old file at `dest` stays until the new one is ready.
    let tmp = part_path(dest);
    let _ = std::fs::remove_file(&tmp);
    match imp::export_audio(&items, duration, &tmp, &ext, progress) {
        Ok(()) => std::fs::rename(&tmp, dest).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            RecorderError::Io(e.to_string())
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// `dir/.name.lastshot-part.ext` for `dir/name.ext`.
fn part_path(dest: &Path) -> std::path::PathBuf {
    let stem = dest.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = dest.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!(".{stem}.lastshot-part.{ext}"))
}

/// Writes the mix as a 16-bit PCM WAV file.
pub fn write_wav(mix: &mut MixStream, dest: &Path, progress: &mut dyn FnMut(f32)) -> RResult<()> {
    use std::io::Write;
    let io = |e: std::io::Error| RecorderError::Io(e.to_string());
    let frames = mix.frames();
    if frames as u64 * 4 + 36 > u32::MAX as u64 {
        return Err(RecorderError::Other("The sound is too long for a WAV file.".into()));
    }
    let mut f = std::io::BufWriter::new(std::fs::File::create(dest).map_err(io)?);
    f.write_all(&compose_fx::wav_header(frames as u32, MIX_RATE, 2)).map_err(io)?;
    let step = MIX_RATE as usize;
    while mix.pos() < frames {
        if super::shrink::is_cancelled() {
            return Err(RecorderError::Other(super::shrink::CANCELLED.into()));
        }
        let w = mix.take(mix.pos() + step)?;
        f.write_all(&w.pcm16(0, w.frames())).map_err(io)?;
        progress(mix.pos() as f32 / frames.max(1) as f32);
    }
    f.flush().map_err(io)
}

/// Threads for drawing frames: leave one core for the encoder and the app.
fn draw_threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).saturating_sub(1).clamp(1, 8)
}

// ===========================================================================
//                        WINDOWS IMPLEMENTATION
// ===========================================================================

#[cfg(all(windows, not(feature = "headless-sim")))]
mod imp {
    use super::compose_px::{composite, decode_size, placement, region_box, Draw, Placement, Planes, Src};
    use super::*;
    use super::compose_fx::Fx;
    use windows::core::PCWSTR;
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED};

    struct Mf;
    impl Mf {
        fn enter() -> RResult<Self> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(err)?;
            }
            Ok(Mf)
        }
    }
    impl Drop for Mf {
        fn drop(&mut self) {
            unsafe {
                let _ = MFShutdown();
                CoUninitialize();
            }
        }
    }

    fn err(e: windows::core::Error) -> RecorderError {
        RecorderError::Win(format!("{} (0x{:08X})", e.message(), e.code().0 as u32))
    }

    fn wide(p: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    fn pack(hi: u32, lo: u32) -> u64 {
        ((hi as u64) << 32) | lo as u64
    }

    unsafe fn attrs(n: u32) -> RResult<IMFAttributes> {
        let mut a: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut a, n).map_err(err)?;
        a.ok_or_else(|| RecorderError::Other("MF attributes".into()))
    }

    unsafe fn reader(path: &Path, video_processing: bool) -> RResult<IMFSourceReader> {
        let ra = attrs(2)?;
        if video_processing {
            ra.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1).map_err(err)?;
        }
        let src = wide(path);
        MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &ra).map_err(|e| {
            RecorderError::Other(format!("Could not open {}: {}", path.display(), e.message()))
        })
    }

    unsafe fn stream_of(r: &IMFSourceReader, kind: windows::core::GUID) -> Option<u32> {
        for i in 0..16 {
            let Ok(t) = r.GetNativeMediaType(i, 0) else { continue };
            if t.GetGUID(&MF_MT_MAJOR_TYPE).ok() == Some(kind) {
                return Some(i);
            }
        }
        None
    }

    unsafe fn seek(r: &IMFSourceReader, seconds: f64) -> RResult<()> {
        if seconds > 0.0 {
            let var = windows::core::PROPVARIANT::from((seconds * HNS_PER_SECOND as f64) as i64);
            r.SetCurrentPosition(&windows::core::GUID::zeroed(), &var).map_err(err)?;
        }
        Ok(())
    }

    /// Seeks to `hns` (also back to 0).
    unsafe fn seek_hns(r: &IMFSourceReader, hns: i64) -> RResult<()> {
        let var = windows::core::PROPVARIANT::from(hns.max(0));
        r.SetCurrentPosition(&windows::core::GUID::zeroed(), &var).map_err(err)
    }

    unsafe fn duration_of(r: &IMFSourceReader) -> f64 {
        r.GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION)
            .ok()
            .and_then(|v| windows::Win32::System::Com::StructuredStorage::PropVariantToInt64(&v).ok())
            .unwrap_or(0) as f64
            / HNS_PER_SECOND as f64
    }

    /// Copies a sample's bytes out.
    unsafe fn sample_bytes(sample: &IMFSample) -> RResult<Vec<u8>> {
        let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
        let mut ptr: *mut u8 = std::ptr::null_mut();
        let mut len = 0u32;
        buf.Lock(&mut ptr, None, Some(&mut len)).map_err(err)?;
        let bytes = std::slice::from_raw_parts(ptr, len as usize).to_vec();
        let _ = buf.Unlock();
        Ok(bytes)
    }

    pub(super) fn media_info(path: &Path) -> RResult<MediaInfo> {
        let _mf = Mf::enter()?;
        unsafe {
            let r = reader(path, false)?;
            let video = stream_of(&r, MFMediaType_Video);
            // Sound: the file's first track (a clip's mix), not Windows' first stream (can be its mic).
            let audio = crate::media::mftracks::first_sound(path, &r);
            if video.is_none() && audio.is_none() {
                return Err(RecorderError::Other("This file has no picture or sound Lastshot can read.".into()));
            }
            let dur = duration_of(&r);
            let (mut w, mut h, mut fps) = (0, 0, None);
            if let Some(v) = video {
                if let Ok(t) = r.GetNativeMediaType(v, 0) {
                    if let Ok(s) = t.GetUINT64(&MF_MT_FRAME_SIZE) {
                        w = (s >> 32) as u32;
                        h = (s & 0xffff_ffff) as u32;
                    }
                    if let Ok(f) = t.GetUINT64(&MF_MT_FRAME_RATE) {
                        let (num, den) = ((f >> 32) as u32, (f & 0xffff_ffff) as u32);
                        if num > 0 && den > 0 {
                            fps = Some(num as f64 / den as f64);
                        }
                    }
                }
            }
            Ok(MediaInfo {
                kind: if video.is_some() { "video" } else { "audio" }.into(),
                duration: dur,
                width: w,
                height: h,
                has_audio: audio.is_some(),
                fps,
            })
        }
    }

    /// A reader giving 16-bit PCM of the first sound stream:
    /// `(reader, stream, rate, channels)`. None without sound.
    unsafe fn pcm_reader(path: &Path) -> RResult<Option<(IMFSourceReader, u32, u32, usize)>> {
        pcm_reader_of(path, 0)
    }

    /// The same for the file's sound track `n` (0 = the first, in the file's own order).
    /// None when the file has no such track.
    unsafe fn pcm_reader_of(path: &Path, n: u32) -> RResult<Option<(IMFSourceReader, u32, u32, usize)>> {
        let r = reader(path, false)?;
        let idx = if n == 0 { crate::media::mftracks::first_sound(path, &r) } else { crate::media::mftracks::sound_streams(path, &r).get(n as usize).copied() };
        let Some(idx) = idx else { return Ok(None) };
        r.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).map_err(err)?;
        r.SetStreamSelection(idx, true).map_err(err)?;
        let t = MFCreateMediaType().map_err(err)?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
        t.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM).map_err(err)?;
        t.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(err)?;
        r.SetCurrentMediaType(idx, None, &t).map_err(err)?;
        let cur = r.GetCurrentMediaType(idx).map_err(err)?;
        let rate = cur.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND).unwrap_or(48_000);
        let ch = cur.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap_or(2) as usize;
        Ok(Some((r, idx, rate, ch)))
    }

    /// One piece's decoder for the mix.
    struct MfPiece {
        r: IMFSourceReader,
        idx: u32,
        ch: usize,
        rate: u32,
        rs: Resampler,
        /// Keeps the pitch at another speed (None at 1x, or when the pitch follows the speed).
        stretch: Option<Stretch>,
        /// The file's sound for this piece is all read (the stretcher's tail may follow).
        read_all: bool,
        fx: Fx,
        start_hns: i64,
        end_hns: i64,
        /// Output frames the piece has, and has given so far.
        len: usize,
        written: usize,
        started: bool,
    }

    impl PieceSource for MfPiece {
        fn next(&mut self) -> RResult<Option<Vec<[f32; 2]>>> {
            unsafe {
                loop {
                    if self.written >= self.len {
                        return Ok(None);
                    }
                    if self.read_all {
                        let Some(mut st) = self.stretch.take() else { return Ok(None) };
                        let mut out = st.finish();
                        out.truncate(self.len - self.written);
                        if out.is_empty() {
                            return Ok(None);
                        }
                        self.fx.process(&mut out);
                        self.written += out.len();
                        return Ok(Some(out));
                    }
                    let mut flags = 0u32;
                    let mut ts = 0i64;
                    let mut sample: Option<IMFSample> = None;
                    self.r
                        .ReadSample(self.idx, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                        .map_err(err)?;
                    if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                        self.read_all = true;
                        continue;
                    }
                    let Some(sample) = sample else { continue };
                    if ts >= self.end_hns {
                        self.read_all = true;
                        continue;
                    }
                    let mut bytes = sample_bytes(&sample)?;
                    // Drop what lies before the in-point (seeking lands on a packet edge).
                    if !self.started {
                        self.started = true;
                        if ts < self.start_hns {
                            let skip = ((self.start_hns - ts) as f64 / HNS_PER_SECOND as f64 * self.rate as f64) as usize
                                * self.ch
                                * 2;
                            bytes.drain(..skip.min(bytes.len()));
                        }
                    }
                    let mut out = self.rs.push(&to_stereo(&bytes, self.ch));
                    if let Some(st) = &mut self.stretch {
                        out = st.push(&out);
                    }
                    out.truncate(self.len - self.written);
                    if out.is_empty() {
                        continue;
                    }
                    self.fx.process(&mut out);
                    self.written += out.len();
                    return Ok(Some(out));
                }
            }
        }
    }

    struct Silent;
    impl PieceSource for Silent {
        fn next(&mut self) -> RResult<Option<Vec<[f32; 2]>>> {
            Ok(None)
        }
    }

    /// Several of a file's sound tracks played together, each at its level (a clip without its
    /// voice chat: the game and the mic). Each part gives the same number of frames in the end;
    /// the sum hands out what every part has so far.
    struct SumPiece {
        parts: Vec<(Box<dyn PieceSource>, f32, Vec<[f32; 2]>, bool)>,
    }

    impl PieceSource for SumPiece {
        fn next(&mut self) -> RResult<Option<Vec<[f32; 2]>>> {
            loop {
                // Every part that is still going has something buffered (or has ended).
                for (src, _, buf, done) in &mut self.parts {
                    while !*done && buf.is_empty() {
                        match src.next()? {
                            Some(f) => buf.extend_from_slice(&f),
                            None => *done = true,
                        }
                    }
                }
                let n = self.parts.iter().filter(|p| !p.3 || !p.2.is_empty()).map(|p| p.2.len()).min().unwrap_or(0);
                let longest = self.parts.iter().map(|p| p.2.len()).max().unwrap_or(0);
                if longest == 0 {
                    return Ok(None);
                }
                // A part that ended early counts as silence for the rest.
                let n = if n == 0 { longest } else { n };
                let mut out = vec![[0.0f32; 2]; n];
                for (_, g, buf, _) in &mut self.parts {
                    let k = n.min(buf.len());
                    for (o, f) in out.iter_mut().zip(buf.drain(..k)) {
                        o[0] += f[0] * *g;
                        o[1] += f[1] * *g;
                    }
                }
                if !out.is_empty() {
                    return Ok(Some(out));
                }
            }
        }
    }

    /// A piece's decoder (its chosen sound tracks summed), or a silent one for a file without sound.
    fn open_piece(item: &AudioItem) -> RResult<Box<dyn PieceSource>> {
        let picks: Vec<&TrackPick> = item.tracks.iter().filter(|t| t.vol > 0.0).collect();
        if item.tracks.is_empty() {
            return open_track(item, 0);
        }
        if picks.len() == 1 && (picks[0].vol - 1.0).abs() < 1e-6 {
            return open_track(item, picks[0].n);
        }
        let mut parts = Vec::with_capacity(picks.len());
        for t in picks {
            parts.push((open_track(item, t.n)?, t.vol.clamp(0.0, 2.0), Vec::new(), false));
        }
        if parts.is_empty() {
            return Ok(Box::new(Silent));
        }
        Ok(Box::new(SumPiece { parts }))
    }

    /// One sound track of a piece's file, decoded for the mix (silent when the file has no such track).
    fn open_track(item: &AudioItem, n: u32) -> RResult<Box<dyn PieceSource>> {
        unsafe {
            let Some((r, idx, rate, ch)) = pcm_reader_of(&item.path, n)? else { return Ok(Box::new(Silent)) };
            seek(&r, item.src_in)?;
            let speed = item.speed();
            let other = (speed - 1.0).abs() > 1e-3;
            // At another speed the sound is resampled as if the file ran faster (the pitch
            // follows, like tape), or stretched in time with the pitch kept.
            let rs = if other && item.pitch { Resampler::new((rate as f64 * speed).round().max(1.0) as u32) } else { Resampler::new(rate) };
            Ok(Box::new(MfPiece {
                r,
                idx,
                ch,
                rate,
                rs,
                stretch: (other && !item.pitch).then(|| Stretch::new(speed, MIX_RATE as f64)),
                read_all: false,
                fx: Fx::new(item.pan, item.eq, item.gate, MIX_RATE as f64),
                start_hns: (item.src_in * HNS_PER_SECOND as f64) as i64,
                end_hns: ((item.src_in + item.duration * speed) * HNS_PER_SECOND as f64) as i64,
                len: (item.duration * MIX_RATE as f64) as usize,
                written: 0,
                started: false,
            }))
        }
    }

    /// Every piece, mixed a window at a time into one `duration`-second track.
    fn mix_stream(items: &[AudioItem], duration: f64) -> MixStream<'static> {
        MixStream::new(items, duration, Box::new(open_piece))
    }

    // -------------------------------------------------------------- peaks

    pub(super) fn audio_peaks(path: &Path, stop: &dyn Fn() -> bool) -> RResult<(f64, Vec<u8>, Vec<u8>)> {
        let _mf = Mf::enter()?;
        unsafe {
            let Some((r, idx, rate, ch)) = pcm_reader(path)? else { return Ok((100.0, Vec::new(), Vec::new())) };
            let rate_b = compose_fx::peaks_rate(duration_of(&r));
            let mut pb = compose_fx::PeakBucketer::new(rate, rate_b);
            let mut first = true;
            loop {
                if stop() {
                    return Err(RecorderError::Other("cancelled".into()));
                }
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample: Option<IMFSample> = None;
                r.ReadSample(idx, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                    .map_err(err)?;
                if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    break;
                }
                let Some(sample) = sample else { continue };
                if first {
                    first = false;
                    if ts > 0 {
                        pb.offset((ts as f64 / HNS_PER_SECOND as f64 * rate as f64) as u64);
                    }
                }
                let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
                let mut ptr: *mut u8 = std::ptr::null_mut();
                let mut len = 0u32;
                buf.Lock(&mut ptr, None, Some(&mut len)).map_err(err)?;
                pb.push_pcm16(std::slice::from_raw_parts(ptr, len as usize), ch);
                let _ = buf.Unlock();
            }
            let (pk, rms) = pb.finish_both();
            Ok((rate_b, pk, rms))
        }
    }

    /// A file's sound, opened for wave decoding: one reader per worker.
    struct WaveSrc {
        r: IMFSourceReader,
        idx: u32,
        rate: u32,
        ch: usize,
        /// The reader has been read from (a later chunk, even the first, has to seek).
        used: std::cell::Cell<bool>,
        /// Last: the reader is released before Media Foundation shuts down.
        _mf: Mf,
    }

    impl WaveSrc {
        unsafe fn open(path: &Path) -> RResult<Option<WaveSrc>> {
            let mf = Mf::enter()?;
            Ok(pcm_reader(path)?.map(|(r, idx, rate, ch)| WaveSrc { used: std::cell::Cell::new(false), _mf: mf, r, idx, rate, ch }))
        }

        /// Decodes the buckets `k0..k1` (`k1` = usize::MAX: to the end of the sound) and hands them
        /// out every ~250 ms as `(first bucket, peaks, rms)`. True when the sound ended in it.
        unsafe fn decode(
            &self,
            rate_b: f64,
            k0: usize,
            k1: usize,
            stop: &(dyn Fn() -> bool + Sync),
            emit: &(dyn Fn(usize, &[u8], &[u8]) + Sync),
        ) -> RResult<bool> {
            let crop = |first: usize, d: &[u8], m: &[u8]| {
                let (lo, hi) = (k0.max(first), k1.min(first + d.len()));
                if hi > lo {
                    emit(lo, &d[lo - first..hi - first], &m[lo - first..hi - first]);
                }
            };
            if k0 > 0 || self.used.get() {
                // A little before, so the decoder has run in when the chunk starts.
                seek_hns(&self.r, (((k0 as f64 / rate_b) - 0.5).max(0.0) * HNS_PER_SECOND as f64) as i64)?;
            }
            self.used.set(true);
            let mut pb = compose_fx::PeakBucketer::new(self.rate, rate_b);
            let mut first = true;
            let mut last = std::time::Instant::now();
            let mut ended = false;
            loop {
                if stop() {
                    return Err(RecorderError::Other("cancelled".into()));
                }
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample: Option<IMFSample> = None;
                self.r.ReadSample(self.idx, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample)).map_err(err)?;
                if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    ended = true;
                    break;
                }
                let Some(sample) = sample else { continue };
                if first {
                    first = false;
                    if ts > 0 {
                        pb.offset((ts as f64 / HNS_PER_SECOND as f64 * self.rate as f64) as u64);
                    }
                }
                let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
                let mut ptr: *mut u8 = std::ptr::null_mut();
                let mut len = 0u32;
                buf.Lock(&mut ptr, None, Some(&mut len)).map_err(err)?;
                pb.push_pcm16(std::slice::from_raw_parts(ptr, len as usize), self.ch);
                let _ = buf.Unlock();
                if pb.done() >= k1 {
                    break;
                }
                if last.elapsed() >= std::time::Duration::from_millis(250) {
                    last = std::time::Instant::now();
                    let (f, d, m) = pb.drain();
                    crop(f, &d, &m);
                }
            }
            if ended {
                pb.tail();
            }
            let (f, d, m) = pb.drain();
            crop(f, &d, &m);
            Ok(ended)
        }
    }

    /// The wave of a file in chunks, `workers` readers at once (each on its own thread, at
    /// below-normal priority when `bg`). `on_start(rate, expected buckets)` comes first; `emit` gets
    /// `(first bucket, peaks, rms)` as buckets are done, roughly left to right. `hint` is the
    /// length in seconds when the file does not say (a fragmented MP4 often has none). Returns
    /// the bucket rate (0 when the file has no sound).
    pub(super) fn wave_stream(
        path: &Path,
        workers: usize,
        bg: bool,
        hint: Option<f64>,
        front: &(dyn Fn() -> Option<f64> + Sync),
        stop: &(dyn Fn() -> bool + Sync),
        on_start: &(dyn Fn(f64, usize) + Sync),
        emit: &(dyn Fn(usize, &[u8], &[u8]) + Sync),
    ) -> RResult<f64> {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let _bg0 = bg.then(crate::bg_work::LowPriority::enter);
        let head = unsafe { WaveSrc::open(path)? };
        let Some(head) = head else { return Ok(0.0) };
        let said = unsafe { duration_of(&head.r) };
        let known = said > 0.0;
        let dur = if known { said } else { hint.filter(|h| h.is_finite() && *h > 0.0).unwrap_or(0.0) };
        let rate_b = compose_fx::peaks_rate(dur);
        let total = (dur * rate_b).ceil() as usize;
        on_start(rate_b, total);
        // About 20 s of sound per chunk. With a length the chunks are counted and the last one reads
        // to the end; without, chunks are tried until one reaches the end of the sound.
        let chunk = ((20.0 * rate_b) as usize).max(1);
        let chunks = if known { total.div_ceil(chunk).max(1) } else { usize::MAX };
        let workers = if known && chunks < 3 { 1 } else { workers.clamp(1, 8) };
        // Which chunk a reader takes next: in order, but a part the page asked for first (a scrub or
        // a jump into the unread) goes to the front; skipped chunks are picked up afterwards.
        let claimed = std::sync::Mutex::new((std::collections::HashSet::<usize>::new(), 0usize));
        let end_at = AtomicUsize::new(usize::MAX);
        let pick = || -> Option<usize> {
            let limit = chunks.min(end_at.load(SeqCst));
            let mut g = claimed.lock().ok()?;
            if let Some(sec) = front() {
                let c = ((sec.max(0.0) * rate_b) as usize) / chunk;
                if c < limit && g.0.insert(c) {
                    g.1 = c + 1;
                    return Some(c);
                }
            }
            let mut c = g.1;
            while c < limit && g.0.contains(&c) {
                c += 1;
            }
            if c >= limit {
                // Past the end: pick up what a jump skipped.
                c = (0..limit).find(|c| !g.0.contains(c))?;
            }
            g.0.insert(c);
            g.1 = c + 1;
            Some(c)
        };
        let failed = std::sync::Mutex::new(None::<RecorderError>);
        let run = |src: &WaveSrc| loop {
            let Some(c) = pick() else { return };
            if failed.lock().map(|f| f.is_some()).unwrap_or(true) {
                return;
            }
            let k1 = if known && c + 1 == chunks { usize::MAX } else { (c + 1) * chunk };
            match unsafe { src.decode(rate_b, c * chunk, k1, stop, emit) } {
                Ok(true) => {
                    end_at.fetch_min(c + 1, SeqCst);
                }
                Ok(false) => {}
                // A seek past the end of a file of unknown length is the end.
                Err(_) if !known && c > 0 && !stop() => {
                    end_at.fetch_min(c, SeqCst);
                }
                Err(e) => {
                    if let Ok(mut f) = failed.lock() {
                        f.get_or_insert(e);
                    }
                    return;
                }
            }
        };
        std::thread::scope(|s| {
            for _ in 1..workers {
                s.spawn(|| {
                    let _bg = bg.then(crate::bg_work::LowPriority::enter);
                    match unsafe { WaveSrc::open(path) } {
                        Ok(Some(src)) => run(&src),
                        Ok(None) => {}
                        Err(e) => {
                            if let Ok(mut f) = failed.lock() {
                                f.get_or_insert(e);
                            }
                        }
                    }
                });
            }
            run(&head);
        });
        match failed.into_inner().ok().flatten() {
            Some(e) => Err(e),
            None => Ok(rate_b),
        }
    }

    // -------------------------------------------------------------- thumbs

    /// One decoded RGB32 frame (top-down BGRA, tight rows).
    type Frame = (i64, Vec<u8>);

    pub(super) fn video_thumbs(path: &Path, times: &[f64], height: u32) -> RResult<Vec<String>> {
        let _mf = Mf::enter()?;
        unsafe {
            let r = reader(path, true)?;
            let stream = stream_of(&r, MFMediaType_Video)
                .ok_or_else(|| RecorderError::Other(format!("{} has no picture", path.display())))?;
            let native = r.GetNativeMediaType(stream, 0).map_err(err)?;
            let size = native.GetUINT64(&MF_MT_FRAME_SIZE).map_err(err)?;
            let (nw, nh) = (((size >> 32) as u32).max(2), ((size & 0xffff_ffff) as u32).max(2));
            let th = (height.clamp(8, 1080) & !1).min(nh & !1).max(2);
            let tw = (((nw as f64 * th as f64 / nh as f64).round() as u32) & !1).clamp(2, 4096);
            // Decode at twice the size when the source allows, then average
            // 2x2: sharper than one big scale step.
            let two = nh >= th * 2 && nw >= tw * 2;
            let (dw, dh) = if two { (tw * 2, th * 2) } else { (tw, th) };
            r.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).map_err(err)?;
            r.SetStreamSelection(stream, true).map_err(err)?;
            let t = MFCreateMediaType().map_err(err)?;
            t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
            t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32).map_err(err)?;
            t.SetUINT64(&MF_MT_FRAME_SIZE, pack(dw, dh)).map_err(err)?;
            r.SetCurrentMediaType(stream, None, &t).map_err(err)?;
            let stride = r
                .GetCurrentMediaType(stream)
                .ok()
                .and_then(|c| c.GetUINT32(&MF_MT_DEFAULT_STRIDE).ok())
                .map(|s| s as i32)
                .unwrap_or((dw * 4) as i32);
            let (dw, dh) = (dw as usize, dh as usize);

            let read = |r: &IMFSourceReader| -> RResult<Option<Frame>> {
                loop {
                    let mut flags = 0u32;
                    let mut ts = 0i64;
                    let mut sample: Option<IMFSample> = None;
                    r.ReadSample(stream, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                        .map_err(err)?;
                    if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                        return Ok(None);
                    }
                    let Some(s) = sample else { continue };
                    let raw = sample_bytes(&s)?;
                    let row = stride.unsigned_abs() as usize;
                    if row < dw * 4 || raw.len() < row * (dh - 1) + dw * 4 {
                        return Err(RecorderError::Other(crate::errors::tagged("This video could not be made: the decoder gave a picture Lastshot does not expect. Try again.", crate::errors::Kind::Encoder, "unexpected frame buffer")));
                    }
                    let mut px = vec![0u8; dw * dh * 4];
                    for y in 0..dh {
                        let sy = if stride < 0 { dh - 1 - y } else { y };
                        px[y * dw * 4..(y + 1) * dw * 4].copy_from_slice(&raw[sy * row..sy * row + dw * 4]);
                    }
                    return Ok(Some((ts, px)));
                }
            };

            let eps = HNS_PER_SECOND / 1000;
            let jump = 2 * HNS_PER_SECOND;
            let mut last: Option<Frame> = None;
            let mut pending: Option<Frame> = None;
            let mut eos = false;
            let mut out = Vec::with_capacity(times.len());
            for &t in times {
                if !t.is_finite() || t < 0.0 {
                    out.push(String::new());
                    continue;
                }
                let want = (t * HNS_PER_SECOND as f64) as i64;
                let anchor = last.as_ref().or(pending.as_ref()).map(|f| f.0);
                let need_seek = match anchor {
                    None => true,
                    Some(a) => want < a || want > a + jump,
                };
                if need_seek {
                    if seek_hns(&r, want).is_err() {
                        out.push(String::new());
                        continue;
                    }
                    last = None;
                    pending = None;
                    eos = false;
                }
                let mut failed = false;
                loop {
                    if let Some(p) = &pending {
                        if p.0 <= want + eps {
                            last = pending.take();
                        } else {
                            break;
                        }
                    }
                    if eos {
                        break;
                    }
                    match read(&r) {
                        Ok(Some(f)) => pending = Some(f),
                        Ok(None) => eos = true,
                        Err(_) => {
                            failed = true;
                            break;
                        }
                    }
                }
                if failed {
                    last = None;
                    pending = None;
                    out.push(String::new());
                    continue;
                }
                let pick = last.as_ref().or(pending.as_ref());
                out.push(pick.map(|f| thumb_png(&f.1, dw, dh, two).unwrap_or_default()).unwrap_or_default());
            }
            Ok(out)
        }
    }

    /// BGRA (optionally halved with a 2x2 average) to a PNG data URL.
    fn thumb_png(bgra: &[u8], w: usize, h: usize, halve: bool) -> Option<String> {
        let (ow, oh) = if halve { (w / 2, h / 2) } else { (w, h) };
        let mut rgb = vec![0u8; ow * oh * 3];
        for y in 0..oh {
            for x in 0..ow {
                let d = (y * ow + x) * 3;
                if halve {
                    for c in 0..3 {
                        let at = |yy: usize, xx: usize| bgra[(yy * w + xx) * 4 + c] as u32;
                        let s = at(y * 2, x * 2) + at(y * 2, x * 2 + 1) + at(y * 2 + 1, x * 2) + at(y * 2 + 1, x * 2 + 1);
                        rgb[d + 2 - c] = ((s + 2) / 4) as u8;
                    }
                } else {
                    let i = (y * w + x) * 4;
                    rgb[d] = bgra[i + 2];
                    rgb[d + 1] = bgra[i + 1];
                    rgb[d + 2] = bgra[i];
                }
            }
        }
        let mut png = Vec::new();
        let enc = image::codecs::png::PngEncoder::new_with_quality(
            &mut png,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Adaptive,
        );
        image::ImageEncoder::write_image(enc, &rgb, ow as u32, oh as u32, image::ExtendedColorType::Rgb8).ok()?;
        use base64::Engine;
        Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png)))
    }

    // -------------------------------------------------------------- sound files

    unsafe fn pcm_type() -> RResult<IMFMediaType> {
        let pcm = MFCreateMediaType().map_err(err)?;
        pcm.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
        pcm.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM).map_err(err)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(err)?;
        pcm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, MIX_RATE).map_err(err)?;
        pcm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).map_err(err)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4).map_err(err)?;
        pcm.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MIX_RATE * 4).map_err(err)?;
        Ok(pcm)
    }

    unsafe fn aac_type(bps: u32) -> RResult<IMFMediaType> {
        let aac = MFCreateMediaType().map_err(err)?;
        aac.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
        aac.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC).map_err(err)?;
        aac.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(err)?;
        aac.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, MIX_RATE).map_err(err)?;
        aac.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).map_err(err)?;
        aac.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, bps / 8).map_err(err)?;
        Ok(aac)
    }

    /// Registered MP3 encoders (Windows ships one on most editions).
    unsafe fn mp3_encoders() -> Vec<IMFActivate> {
        let info = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Audio, guidSubtype: MFAudioFormat_MP3 };
        let flags = MFT_ENUM_FLAG(
            MFT_ENUM_FLAG_SYNCMFT.0
                | MFT_ENUM_FLAG_ASYNCMFT.0
                | MFT_ENUM_FLAG_LOCALMFT.0
                | MFT_ENUM_FLAG_TRANSCODE_ONLY.0
                | MFT_ENUM_FLAG_SORTANDFILTER.0,
        );
        let mut arr: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut n = 0u32;
        if MFTEnumEx(MFT_CATEGORY_AUDIO_ENCODER, flags, None, Some(&info), &mut arr, &mut n).is_err() || arr.is_null() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for i in 0..n as usize {
            if let Some(a) = (*arr.add(i)).take() {
                out.push(a);
            }
        }
        CoTaskMemFree(Some(arr as *const _));
        out
    }

    pub(super) fn mp3_available() -> bool {
        let Ok(_mf) = Mf::enter() else { return false };
        unsafe { !mp3_encoders().is_empty() }
    }

    /// An MP3 output type the encoder offers for 48 kHz stereo, about
    /// 192 kbps (or the best it has below 320).
    unsafe fn mp3_type() -> RResult<IMFMediaType> {
        let none = || RecorderError::Other("MP3 is not available on this PC (Windows has no MP3 encoder here).".into());
        let encoders = mp3_encoders();
        if encoders.is_empty() {
            return Err(none());
        }
        let pcm = pcm_type()?;
        for act in &encoders {
            let Ok(mft) = act.ActivateObject::<IMFTransform>() else { continue };
            let _ = mft.SetInputType(0, &pcm, 0);
            let mut best: Option<(u32, IMFMediaType)> = None;
            for i in 0..256 {
                let Ok(t) = mft.GetOutputAvailableType(0, i) else { break };
                let rate = t.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND).unwrap_or(0);
                let ch = t.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap_or(0);
                let bytes = t.GetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND).unwrap_or(0);
                if rate != MIX_RATE || ch != 2 || bytes == 0 || bytes > 40_000 {
                    continue;
                }
                // Closest to 24000 bytes/s (192 kbps), preferring above.
                let score = if bytes >= 24_000 { bytes - 24_000 } else { (24_000 - bytes) * 2 };
                if best.as_ref().map_or(true, |b| score < b.0) {
                    best = Some((score, t));
                }
            }
            let _ = act.ShutdownObject();
            if let Some((_, t)) = best {
                return Ok(t);
            }
        }
        // The encoder lists no types: describe one by hand.
        let t = MFCreateMediaType().map_err(err)?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
        t.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_MP3).map_err(err)?;
        t.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, MIX_RATE).map_err(err)?;
        t.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).map_err(err)?;
        t.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24_000).map_err(err)?;
        t.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 1).map_err(err)?;
        Ok(t)
    }

    pub(super) fn export_audio(
        items: &[AudioItem],
        duration: f64,
        dest: &Path,
        ext: &str,
        progress: &mut dyn FnMut(f32),
    ) -> RResult<()> {
        let _mf = Mf::enter()?;
        // Check the encoder before the (slow) mix.
        let mp3 = if ext == "mp3" { Some(unsafe { mp3_type() }?) } else { None };
        let mut mix = mix_stream(items, duration);
        let r = match ext {
            "wav" => write_wav(&mut mix, dest, progress),
            _ => unsafe {
                let (container, out) = match mp3 {
                    Some(t) => (MFTranscodeContainerType_MP3, t),
                    None => (MFTranscodeContainerType_MPEG4, aac_type(192_000)?),
                };
                write_sound(&mut mix, dest, &container, &out, progress)
            },
        };
        if r.is_err() {
            let _ = std::fs::remove_file(dest);
        }
        progress(1.0);
        r
    }

    unsafe fn write_sound(
        mix: &mut MixStream,
        dest: &Path,
        container: &windows::core::GUID,
        out_type: &IMFMediaType,
        progress: &mut dyn FnMut(f32),
    ) -> RResult<()> {
        let wa = attrs(2)?;
        wa.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, container).map_err(err)?;
        let _ = wa.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);
        let out = wide(dest);
        let writer = MFCreateSinkWriterFromURL(PCWSTR(out.as_ptr()), None, &wa).map_err(err)?;
        let s = writer.AddStream(out_type).map_err(err)?;
        writer.SetInputMediaType(s, &pcm_type()?, None).map_err(err)?;
        writer.BeginWriting().map_err(err)?;
        let chunk = (MIX_RATE / 2) as usize;
        while mix.pos() < mix.frames() {
            if super::super::shrink::is_cancelled() {
                return Err(RecorderError::Other(super::super::shrink::CANCELLED.into()));
            }
            write_audio(&writer, s, mix, mix.pos() + chunk)?;
            progress(mix.pos() as f32 / mix.frames().max(1) as f32);
        }
        writer.Finalize().map_err(err)
    }

    // -------------------------------------------------------------- pictures

    /// The decoder of a picture clip being drawn.
    struct Clip {
        reader: IMFSourceReader,
        stream: u32,
        /// The decoder's output type (its pitch and padding).
        cur: IMFMediaType,
        fw: usize,
        fh: usize,
        /// Decoded frame waiting to be shown, with its source time.
        next: Option<(i64, Vec<u8>)>,
        /// Frame on screen now.
        current: Option<Vec<u8>>,
        ended: bool,
    }

    /// Opens `path` decoding NV12 at `w x h` (MF scales), from `src_in`.
    unsafe fn open_clip(path: &Path, src_in: f64, w: u32, h: u32) -> RResult<Clip> {
        let r = reader(path, true)?;
        let stream = stream_of(&r, MFMediaType_Video)
            .ok_or_else(|| RecorderError::Other(format!("{} has no picture", path.display())))?;
        r.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).map_err(err)?;
        r.SetStreamSelection(stream, true).map_err(err)?;
        let nv12 = MFCreateMediaType().map_err(err)?;
        nv12.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        nv12.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(err)?;
        nv12.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(err)?;
        r.SetCurrentMediaType(stream, None, &nv12).map_err(err)?;
        let cur = r.GetCurrentMediaType(stream).map_err(err)?;
        seek(&r, src_in)?;
        Ok(Clip { reader: r, stream, cur, fw: w as usize, fh: h as usize, next: None, current: None, ended: false })
    }

    /// Copies a decoded NV12 sample into a tight buffer, reading its real
    /// pitch and plane offset (decoders pad both).
    unsafe fn sample_nv12(sample: &IMFSample, cur: &IMFMediaType, w: usize, h: usize) -> RResult<Vec<u8>> {
        let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
        let (y, uv) = crate::media::shrink::read_nv12(&buf, cur, 0, 0, w as u32, h as u32)?;
        let mut out = y;
        out.extend_from_slice(&uv);
        Ok(out)
    }

    impl Clip {
        /// Decodes up to the frame shown at source time `src_hns`.
        unsafe fn advance(&mut self, src_hns: i64) -> RResult<()> {
            loop {
                if let Some((ts, _)) = &self.next {
                    if *ts <= src_hns {
                        self.current = self.next.take().map(|(_, f)| f);
                        continue;
                    }
                    break;
                }
                if self.ended {
                    break;
                }
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample: Option<IMFSample> = None;
                self.reader
                    .ReadSample(self.stream, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                    .map_err(err)?;
                if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    self.ended = true;
                    continue;
                }
                if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                    self.cur = self.reader.GetCurrentMediaType(self.stream).map_err(err)?;
                }
                if let Some(s) = sample {
                    self.next = Some((ts, sample_nv12(&s, &self.cur, self.fw, self.fh)?));
                }
            }
            Ok(())
        }

        /// The frame on screen (or the first one, if the source starts a
        /// little after the in-point).
        fn picture(&self) -> Option<&Vec<u8>> {
            self.current.as_ref().or(self.next.as_ref().map(|n| &n.1))
        }

        fn src<'a>(&self, pic: &'a [u8]) -> Src<'a> {
            let n = self.fw * self.fh;
            Src { w: self.fw, h: self.fh, y: &pic[..n], uv: &pic[n..], a: None, ca: None }
        }
    }

    /// A picture piece being drawn.
    enum Source {
        /// `plain`: whole, centred, fitted; decoded at the fitted size.
        Video { clip: Clip, pl: Placement, plain: bool },
        Still { planes: Planes, pl: Placement },
        Nothing,
    }

    /// Opens a picture piece; a video is sought to `from` (source seconds).
    unsafe fn open_source(item: &VideoItem, w: u32, h: u32, from: f64) -> RResult<Source> {
        let pose = item.pose();
        if let Some(path) = &item.path {
            let info = super::super::library::probe(path)?;
            let (nw, nh) = (info.width.max(2), info.height.max(2));
            let pl = placement(&pose, nw as f64, nh as f64, w as f64, h as f64);
            let plain = pose.is_plain();
            let (dw, dh) = if plain { fit(nw, nh, w, h) } else { decode_size(&pl, nw, nh) };
            let clip = open_clip(path, from, dw, dh)?;
            let pl = pl.rescaled_source(dw as f64 / nw as f64, dh as f64 / nh as f64);
            return Ok(Source::Video { clip, pl, plain });
        }
        let Some(png) = &item.png else { return Ok(Source::Nothing) };
        let mut img = decode_png(png)?;
        let (nw, nh) = (img.width().max(1), img.height().max(1));
        let pl = placement(&pose, nw as f64, nh as f64, w as f64, h as f64);
        // Big pictures are scaled down once, with a good filter.
        let (dw, dh) = decode_size(&pl, nw, nh);
        if dw < nw & !1 || dh < nh & !1 {
            img = image::imageops::resize(&img, dw, dh, image::imageops::FilterType::Triangle);
        }
        let Some(planes) = Planes::from_rgba(img.width() as usize, img.height() as usize, img.as_raw()) else { return Ok(Source::Nothing) };
        let pl = pl.rescaled_source(img.width() as f64 / nw as f64, img.height() as f64 / nh as f64);
        Ok(Source::Still { planes, pl })
    }

    /// Puts a `fw x fh` NV12 picture in the middle of a `w x h` frame.
    fn place(frame: &mut [u8], w: usize, h: usize, pic: &[u8], fw: usize, fh: usize) {
        let ox = ((w - fw) / 2) & !1;
        let oy = ((h - fh) / 2) & !1;
        for r in 0..fh {
            let d = (oy + r) * w + ox;
            frame[d..d + fw].copy_from_slice(&pic[r * fw..r * fw + fw]);
        }
        let (duv, suv) = (w * h, fw * fh);
        for r in 0..fh / 2 {
            let d = duv + (oy / 2 + r) * w + ox;
            frame[d..d + fw].copy_from_slice(&pic[suv + r * fw..suv + r * fw + fw]);
        }
    }

    /// The blurred background: the bottom picture drawn to cover a small
    /// copy of the frame, blurred there (cheap at 1/8 size) and stretched,
    /// darkened, over the whole frame.
    /// `alpha`: the clip's own fade (the background is part of the clip, so it fades with it).
    fn blur_behind(frame: &mut [u8], w: usize, h: usize, src: &Source, alpha: f32, small: &mut Vec<u8>, scratch: &mut Vec<f32>) {
        if alpha <= 0.002 {
            return;
        }
        let sw = ((w / 8).max(8) + 1) & !1;
        let sh = ((h / 8).max(8) + 1) & !1;
        small.clear();
        small.resize(sw * sh, 16);
        small.resize(sw * sh * 3 / 2, 128);
        let draw = match src {
            Source::Video { clip, pl, .. } => clip.picture().and_then(|pic| Draw::new(clip.src(pic), &compose_px::cover(pl, sw as f64, sh as f64), sw, sh)),
            Source::Still { planes, pl } => Draw::new(planes.src(), &compose_px::cover(pl, sw as f64, sh as f64), sw, sh),
            Source::Nothing => None,
        };
        let Some(d) = draw else { return };
        composite(small, sw, sh, &[d], 1);
        let sigma = (sw.min(sh) as f64 * 0.06).max(2.0);
        compose_px::blur(small, sw, sh, (0, 0, sw, sh), sigma, scratch);
        compose_px::upscale_into(frame, w, h, small, sw, sh, 0.72 * alpha.clamp(0.0, 1.0));
    }

    /// Renders; returns the video bitrate used.
    pub(super) fn render(p: &Project, dest: &Path, progress: &mut dyn FnMut(f32)) -> RResult<u32> {
        let _mf = Mf::enter()?;
        // The sound is mixed as the encoder goes (a fresh mix per attempt).
        let duration = p.duration();
        let mix = || (!p.audio.is_empty()).then(|| mix_stream(&p.audio, duration));
        // The user's game and apps go first; an export only takes what is spare.
        let _prio = crate::media::below_normal::BelowNormal::enter();
        let r = unsafe { encode(p, dest, mix().as_mut(), true, progress) };
        match r {
            Ok(bps) => Ok(bps),
            // A cancel is not a hardware problem: no second try.
            Err(e) if super::super::shrink::is_cancelled() => {
                let _ = std::fs::remove_file(dest);
                Err(e)
            }
            Err(e) => {
                log::warn!("[lastshot] hardware render failed ({e}); retrying in software");
                let _ = std::fs::remove_file(dest);
                unsafe { encode(p, dest, mix().as_mut(), false, progress) }
            }
        }
    }

    unsafe fn encode(
        p: &Project,
        dest: &Path,
        mut mix: Option<&mut MixStream>,
        hardware: bool,
        progress: &mut dyn FnMut(f32),
    ) -> RResult<u32> {
        let (w, h) = (p.width as usize, p.height as usize);
        let duration = p.duration();
        let has_audio = mix.is_some();
        let plan = super::super::shrink::quality_plan(p.width, p.height, p.fps, has_audio);
        let audio_bps = if has_audio { plan.audio_bps } else { 0 };
        // Balanced and Small trade picture detail for size (never below a watchable floor).
        let plan_bps = ((plan.video_bps as f64 * quality_factor(p.quality.as_deref())) as u32).max(600_000).min(plan.video_bps);
        let video_bps = match p.target_mb {
            Some(mb) if mb > 0.0 => {
                let budget = mb * 1_048_576.0 * 8.0 * 0.9 / duration.max(0.1) - audio_bps as f64;
                if budget < 150_000.0 {
                    return Err(RecorderError::Other(format!(
                        "{mb:.0} MB is too small for {duration:.0} s. Make it shorter or pick a bigger size."
                    )));
                }
                (budget as u32).min(plan_bps)
            }
            _ => plan_bps,
        };

        let wa = attrs(3)?;
        wa.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4).map_err(err)?;
        let _ = wa.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);
        let _ = wa.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, hardware as u32);
        let out = wide(dest);
        // Level and colour tags are best effort: a sink that takes them at
        // AddStream and rejects them later (input type, BeginWriting) gets a
        // second try without them.
        let build = |tagged: bool| -> Result<(IMFSinkWriter, u32, Option<u32>), RecorderError> {
        let writer = MFCreateSinkWriterFromURL(PCWSTR(out.as_ptr()), None, &wa).map_err(err)?;

        let h264 = MFCreateMediaType().map_err(err)?;
        h264.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        h264.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(err)?;
        h264.SetUINT32(&MF_MT_AVG_BITRATE, video_bps).map_err(err)?;
        h264.SetUINT64(&MF_MT_FRAME_SIZE, pack(p.width, p.height)).map_err(err)?;
        h264.SetUINT64(&MF_MT_FRAME_RATE, pack(p.fps, 1)).map_err(err)?;
        h264.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(err)?;
        h264.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(err)?;
        let _ = h264.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main.0 as u32);
        // BT.709 limited range is what the compositor converts to.
        if tagged {
            crate::media::h264tags::set(&h264, p.width, p.height, p.fps, video_bps, Some(false));
        }
        let v_out = writer.AddStream(&h264).map_err(err)?;

        let vin = MFCreateMediaType().map_err(err)?;
        vin.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        vin.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(err)?;
        vin.SetUINT64(&MF_MT_FRAME_SIZE, pack(p.width, p.height)).map_err(err)?;
        vin.SetUINT32(&MF_MT_DEFAULT_STRIDE, p.width).map_err(err)?;
        vin.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1).map_err(err)?;
        vin.SetUINT64(&MF_MT_FRAME_RATE, pack(p.fps, 1)).map_err(err)?;
        vin.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(err)?;
        vin.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(err)?;
        writer.SetInputMediaType(v_out, &vin, None).map_err(err)?;

        let a_out = if has_audio {
            let s = writer.AddStream(&aac_type(audio_bps)?).map_err(err)?;
            writer.SetInputMediaType(s, &pcm_type()?, None).map_err(err)?;
            Some(s)
        } else {
            None
        };
        writer.BeginWriting().map_err(err)?;
            Ok((writer, v_out, a_out))
        };
        let (writer, v_out, a_out) = match build(true) {
            Ok(x) => x,
            Err(e) => {
                log::warn!("[lastshot] the writer refused the level/colour tags ({e:?}), writing without them");
                build(false)?
            }
        };

        // Overlays, converted once.
        let mut layers = Vec::new();
        for o in &p.overlays {
            let mut img = decode_png(&o.png)?;
            if o.scale.is_finite() && o.scale > 0.0 && (o.scale - 1.0).abs() > 0.01 {
                let k = o.scale.min(8.0);
                let (nw, nh) = (((img.width() as f64 * k).round() as u32).max(1), ((img.height() as f64 * k).round() as u32).max(1));
                img = image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Triangle);
            }
            let x = (o.x as f64 * w as f64).round() as i64;
            let y = (o.y as f64 * h as f64).round() as i64;
            if let Some(l) = Layer::from_rgba(&img, x, y, o.opacity, w, h) {
                layers.push((o.start, o.start + o.duration, l));
            }
        }

        let frame_hns = HNS_PER_SECOND / p.fps as i64;
        let total_frames = (duration * p.fps as f64).round().max(1.0) as i64;
        let order = p.draw_order();
        let threads = draw_threads();
        let mut sources: Vec<Option<Source>> = p.video.iter().map(|_| None).collect();
        let mut frame = black_frame(w, h);
        let mut scratch: Vec<f32> = Vec::new();
        let mut small: Vec<u8> = Vec::new();
        let (bg_y, bg_u, bg_v) = match p.bg {
            Some(Background::Color { rgb }) => {
                let (y, u, v) = yuv(rgb[0] as f32, rgb[1] as f32, rgb[2] as f32);
                (y.round().clamp(16.0, 235.0) as u8, u.round().clamp(16.0, 240.0) as u8, v.round().clamp(16.0, 240.0) as u8)
            }
            _ => (16, 128, 128),
        };
        let blur_bg = matches!(p.bg, Some(Background::Blur));
        let chunk = (MIX_RATE / 2) as usize;
        let mut last_pct = -1i64;

        for k in 0..total_frames {
            if super::super::shrink::is_cancelled() {
                return Err(RecorderError::Other(super::super::shrink::CANCELLED.into()));
            }
            let t = k as f64 / p.fps as f64;
            // Decoders exist only while their piece is on screen.
            for (i, v) in p.video.iter().enumerate() {
                if !v.active(t) {
                    sources[i] = None;
                } else if sources[i].is_none() {
                    sources[i] = Some(open_source(v, p.width, p.height, v.src_at(t))?);
                }
            }
            let active: Vec<usize> = order.iter().copied().filter(|&i| sources[i].is_some()).collect();
            for &i in &active {
                if let Some(Source::Video { clip, .. }) = &mut sources[i] {
                    clip.advance((p.video[i].src_at(t) * HNS_PER_SECOND as f64) as i64)?;
                }
            }

            frame[..w * h].fill(bg_y);
            for c in frame[w * h..].chunks_exact_mut(2) {
                c[0] = bg_u;
                c[1] = bg_v;
            }
            if blur_bg {
                if let Some(&i) = active.first() {
                    if let Some(src) = &sources[i] {
                        blur_behind(&mut frame, w, h, src, p.video[i].alpha(t), &mut small, &mut scratch);
                    }
                }
            }
            // Fast path: a bottom clip shown whole is decoded at its fitted
            // size and copied in; only what lies above it is sampled.
            let mut above = &active[..];
            if let Some((&i, rest)) = active.split_first() {
                if let Some(Source::Video { clip, plain: true, .. }) = &sources[i] {
                    if p.video[i].alpha(t) >= 0.999 {
                        if let Some(pic) = clip.picture() {
                            place(&mut frame, w, h, pic, clip.fw, clip.fh);
                        }
                        above = rest;
                    }
                }
            }
            if !above.is_empty() {
                let draws: Vec<Draw> = above
                    .iter()
                    .filter_map(|&i| {
                        let d = match sources[i].as_ref()? {
                            Source::Video { clip, pl, .. } => Draw::new(clip.src(clip.picture()?), pl, w, h),
                            Source::Still { planes, pl } => Draw::new(planes.src(), pl, w, h),
                            Source::Nothing => None,
                        }?;
                        Some(d.with_alpha(p.video[i].alpha(t)))
                    })
                    .collect();
                composite(&mut frame, w, h, &draws, threads);
            }
            for r in &p.regions {
                if t < r.start || t >= r.start + r.duration {
                    continue;
                }
                let Some(bx) = region_box(r.x, r.y, r.w, r.h, w, h) else { continue };
                match r.kind {
                    RegionKind::Pixelate => compose_px::pixelate(&mut frame, w, h, bx, r.strength),
                    RegionKind::Blur => compose_px::blur(&mut frame, w, h, bx, r.strength, &mut scratch),
                }
            }
            for (s, e, l) in &layers {
                if t >= *s && t < *e {
                    l.blend(&mut frame, w, h);
                }
            }

            let buf = MFCreateMemoryBuffer(frame.len() as u32).map_err(err)?;
            let mut dst: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut dst, None, None).map_err(err)?;
            std::ptr::copy_nonoverlapping(frame.as_ptr(), dst, frame.len());
            let _ = buf.Unlock();
            buf.SetCurrentLength(frame.len() as u32).map_err(err)?;
            let sample = MFCreateSample().map_err(err)?;
            sample.AddBuffer(&buf).map_err(err)?;
            sample.SetSampleTime(k * frame_hns).map_err(err)?;
            sample.SetSampleDuration(frame_hns).map_err(err)?;
            writer.WriteSample(v_out, &sample).map_err(err)?;

            // Keep the sound about half a second ahead of the picture.
            if let (Some(a), Some(m)) = (a_out, mix.as_deref_mut()) {
                let want = (((t + 0.5) * MIX_RATE as f64) as usize).min(m.frames());
                while m.pos() < want {
                    write_audio(&writer, a, m, (m.pos() + chunk).min(want))?;
                }
            }
            let pct = k * 100 / total_frames;
            if pct != last_pct {
                last_pct = pct;
                progress(pct as f32 / 100.0);
            }
        }
        if let (Some(a), Some(m)) = (a_out, mix) {
            while m.pos() < m.frames() {
                write_audio(&writer, a, m, m.pos() + chunk)?;
            }
        }
        drop(sources);
        writer.Finalize().map_err(err)?;
        Ok(video_bps)
    }

    /// Mixes the next frames (up to `to`) and hands them to the writer.
    unsafe fn write_audio(writer: &IMFSinkWriter, stream: u32, m: &mut MixStream, to: usize) -> RResult<()> {
        let from = m.pos();
        let w = m.take(to)?;
        let to = m.pos();
        let bytes = w.pcm16(0, w.frames());
        if bytes.is_empty() {
            return Ok(());
        }
        let buf = MFCreateMemoryBuffer(bytes.len() as u32).map_err(err)?;
        let mut dst: *mut u8 = std::ptr::null_mut();
        buf.Lock(&mut dst, None, None).map_err(err)?;
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
        let _ = buf.Unlock();
        buf.SetCurrentLength(bytes.len() as u32).map_err(err)?;
        let s = MFCreateSample().map_err(err)?;
        s.AddBuffer(&buf).map_err(err)?;
        s.SetSampleTime(from as i64 * HNS_PER_SECOND / MIX_RATE as i64).map_err(err)?;
        s.SetSampleDuration((to - from) as i64 * HNS_PER_SECOND / MIX_RATE as i64).map_err(err)?;
        writer.WriteSample(stream, &s).map_err(err)?;
        Ok(())
    }
}

#[cfg(any(not(windows), feature = "headless-sim"))]
mod imp {
    use super::*;
    fn no<T>() -> RResult<T> {
        Err(RecorderError::Other("requires Windows".into()))
    }
    pub(super) fn render(_p: &Project, _dest: &Path, _progress: &mut dyn FnMut(f32)) -> RResult<u32> {
        no()
    }
    pub(super) fn media_info(_path: &Path) -> RResult<MediaInfo> {
        no()
    }
    pub(super) fn audio_peaks(_path: &Path, _stop: &dyn Fn() -> bool) -> RResult<(f64, Vec<u8>, Vec<u8>)> {
        no()
    }
    pub(super) fn wave_stream(
        _path: &Path,
        _workers: usize,
        _bg: bool,
        _hint: Option<f64>,
        _front: &(dyn Fn() -> Option<f64> + Sync),
        _stop: &(dyn Fn() -> bool + Sync),
        _on_start: &(dyn Fn(f64, usize) + Sync),
        _emit: &(dyn Fn(usize, &[u8], &[u8]) + Sync),
    ) -> RResult<f64> {
        no()
    }
    pub(super) fn video_thumbs(_path: &Path, _times: &[f64], _height: u32) -> RResult<Vec<String>> {
        no()
    }
    pub(super) fn mp3_available() -> bool {
        false
    }
    pub(super) fn export_audio(
        _items: &[AudioItem],
        _duration: f64,
        _dest: &Path,
        _ext: &str,
        _progress: &mut dyn FnMut(f32),
    ) -> RResult<()> {
        no()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(volume: f32, duration: f64, fade_in: f64, fade_out: f64) -> AudioItem {
        AudioItem {
            path: PathBuf::new(),
            start: 0.0,
            duration,
            src_in: 0.0,
            volume,
            fade_in,
            fade_out,
            pan: 0.0,
            eq: [0.0; 3],
            gate: None,
            rate: 1.0,
            pitch: false,
            tracks: Vec::new(),
        }
    }

    fn video(json: &str) -> VideoItem {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn speed_moves_the_source_and_dissolves_lead_in() {
        let v = video(r#"{"path":"a.mp4","start":4,"duration":2,"srcIn":10,"rate":2,"xfade":1,"fadeOut":0.5}"#);
        assert_eq!(v.src_at(5.0), 12.0);
        assert_eq!(v.src_at(4.0), 10.0);
        // Before its start (the dissolve's lead-in) it holds the in-point: never footage the cut left out.
        assert_eq!((v.src_at(3.5), v.src_at(3.0)), (10.0, 10.0));
        assert!(v.active(3.5) && !v.active(2.9) && !v.active(6.0));
        assert!((v.alpha(3.5) - 0.5).abs() < 1e-6);
        assert_eq!(v.alpha(4.5), 1.0);
        assert!((v.alpha(5.75) - 0.5).abs() < 1e-6);
        let freeze = video(r#"{"path":"a.mp4","start":0,"duration":3,"srcIn":7,"rate":0}"#);
        assert_eq!(freeze.src_at(2.5), 7.0);
        // A dissolve never reaches before the timeline start.
        let first = video(r#"{"path":"a.mp4","start":0.4,"duration":3,"xfade":1}"#);
        assert!((first.lead() - 0.4).abs() < 1e-9);
        let plain = video(r#"{"path":"a.mp4","start":0,"duration":3}"#);
        assert_eq!((plain.speed(), plain.alpha(0.0)), (1.0, 1.0));
        let wild = video(r#"{"path":"a.mp4","start":0,"duration":3,"rate":500}"#);
        assert_eq!(wild.speed(), MAX_RATE);
    }

    #[test]
    fn later_clips_draw_over_earlier_ones_on_a_track() {
        let p: Project = serde_json::from_str(
            r#"{"width":64,"height":64,"fps":30,"video":[
                {"path":"b.mp4","start":5,"duration":2,"z":0},
                {"path":"top.mp4","start":0,"duration":2,"z":1},
                {"path":"a.mp4","start":0,"duration":6,"z":0}]}"#,
        )
        .unwrap();
        assert_eq!(p.draw_order(), vec![2, 0, 1]);
    }

    #[test]
    fn background_and_quality_parse() {
        let p: Project = serde_json::from_str(
            r#"{"width":64,"height":64,"fps":30,"video":[],"bg":{"kind":"color","rgb":[255,0,10]},"quality":"small"}"#,
        )
        .unwrap();
        assert_eq!(p.bg, Some(Background::Color { rgb: [255, 0, 10] }));
        assert_eq!(quality_factor(p.quality.as_deref()), 0.35);
        let b: Project = serde_json::from_str(r#"{"width":64,"height":64,"fps":30,"video":[],"bg":{"kind":"blur"}}"#).unwrap();
        assert_eq!(b.bg, Some(Background::Blur));
        assert_eq!(quality_factor(None), 1.0);
        let a: AudioItem = serde_json::from_str(r#"{"path":"a.wav","start":0,"duration":1,"rate":0}"#).unwrap();
        assert_eq!(a.speed(), 1.0);
    }

    #[test]
    fn fades_ramp_volume() {
        let a = item(0.5, 10.0, 2.0, 4.0);
        assert_eq!(gain(&a, 0.0), 0.0);
        assert!((gain(&a, 1.0) - 0.25).abs() < 1e-6);
        assert!((gain(&a, 5.0) - 0.5).abs() < 1e-6);
        assert!((gain(&a, 8.0) - 0.25).abs() < 1e-6);
    }

    #[test]
    fn resampler_keeps_length() {
        let mut r = Resampler::new(44_100);
        let input = vec![[0.5f32, -0.5]; 44_100];
        let mut n = 0;
        for c in input.chunks(1000) {
            n += r.push(c).len();
        }
        assert!((n as i64 - 48_000).abs() < 4, "{n}");
        let mut same = Resampler::new(48_000);
        assert_eq!(same.push(&[[1.0, 1.0]; 10]).len(), 9);
    }

    /// A piece of constant frames, handed out in uneven blocks.
    struct Fake {
        left: usize,
        v: [f32; 2],
        block: usize,
    }
    impl PieceSource for Fake {
        fn next(&mut self) -> RResult<Option<Vec<[f32; 2]>>> {
            if self.left == 0 {
                return Ok(None);
            }
            let n = self.block.min(self.left);
            self.left -= n;
            Ok(Some(vec![self.v; n]))
        }
    }
    fn fake(open_count: &std::cell::Cell<usize>) -> OpenPiece<'_> {
        Box::new(move |it: &AudioItem| {
            open_count.set(open_count.get() + 1);
            Ok(Box::new(Fake { left: (it.duration * MIX_RATE as f64) as usize, v: [0.25, 0.5], block: 777 }) as Box<dyn PieceSource>)
        })
    }

    #[test]
    fn mix_adds_at_the_right_place() {
        let opened = std::cell::Cell::new(0);
        let mut a = item(1.0, 1.0, 0.0, 0.0);
        a.start = 1.0;
        let mut m = MixStream::new(&[a], 2.0, fake(&opened));
        let r = MIX_RATE as usize;
        // Nothing is opened before the piece starts.
        let w = m.take(r / 2).unwrap();
        assert_eq!(opened.get(), 0);
        assert!(w.samples.iter().all(|&x| x == 0.0));
        // Odd window sizes: every frame lands once, in its place.
        let mut all = w.samples;
        while m.pos() < m.frames() {
            let to = m.pos() + 1234;
            all.extend(m.take(to).unwrap().samples);
        }
        assert_eq!(all.len(), 2 * r * 2);
        assert_eq!(opened.get(), 1);
        assert_eq!((all[r * 2], all[r * 2 + 1]), (0.25, 0.5));
        assert_eq!(all[r * 2 - 2], 0.0);
        assert_eq!(all[(2 * r - 1) * 2], 0.25);
        let pcm = Mix { samples: all[r * 2..r * 2 + 2].to_vec() }.pcm16(0, 1);
        assert_eq!(i16::from_le_bytes([pcm[0], pcm[1]]), (0.25 * 32767.0) as i16);
    }

    #[test]
    fn mix_sums_overlapping_pieces_with_fades_and_closes_finished_ones() {
        let opened = std::cell::Cell::new(0);
        let a = item(1.0, 1.0, 0.0, 0.0);
        let mut b = item(2.0, 1.0, 0.5, 0.0);
        b.start = 0.5;
        let mut m = MixStream::new(&[b, a], 3.0, fake(&opened));
        let r = MIX_RATE as usize;
        let w = m.take(r).unwrap();
        // 0.75 s: a (0.25, 0.5) + b at 0.25 s into its 0.5 s fade-in (2.0 * 0.5 * (0.25, 0.5)) = (0.5, 1.0);
        // the right channel is past -1 dBFS, so the limiter turns both down together to (0.5, 1.0) * LIMIT.
        let i = (r * 3 / 4) * 2;
        assert!((w.samples[i] - 0.5 * LIMIT).abs() < 1e-3, "{}", w.samples[i]);
        assert!((w.samples[i + 1] - LIMIT).abs() < 1e-3, "{}", w.samples[i + 1]);
        m.take(3 * r).unwrap();
        assert!(m.live.is_empty());
    }

    #[test]
    fn stereo_from_mono_and_stereo() {
        let mono = [16384i16.to_le_bytes(), (-16384i16).to_le_bytes()].concat();
        assert_eq!(to_stereo(&mono, 1), vec![[0.5, 0.5], [-0.5, -0.5]]);
        let st = [16384i16.to_le_bytes(), 0i16.to_le_bytes()].concat();
        assert_eq!(to_stereo(&st, 2), vec![[0.5, 0.0]]);
    }

    #[test]
    fn fit_keeps_shape_and_even() {
        assert_eq!(fit(1920, 1080, 1080, 1920), (1080, 608));
        assert_eq!(fit(1080, 1920, 1920, 1080), (608, 1080));
        assert_eq!(fit(1920, 1080, 1280, 720), (1280, 720));
    }

    #[test]
    fn opaque_white_layer_turns_frame_white() {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 255, 255, 255]));
        let mut f = black_frame(8, 8);
        Layer::from_rgba(&img, 2, 2, 1.0, 8, 8).unwrap().blend(&mut f, 8, 8);
        assert_eq!(f[2 * 8 + 2], 235);
        assert_eq!(f[0], 16);
        // Chroma of white stays neutral.
        assert_eq!(f[64 + 8 + 2], 128);
        // Half-transparent: halfway.
        let mut g = black_frame(8, 8);
        Layer::from_rgba(&img, 0, 0, 0.5, 8, 8).unwrap().blend(&mut g, 8, 8);
        assert!((124..=127).contains(&g[0]), "{}", g[0]);
    }

    #[test]
    fn layer_is_clipped_to_the_frame() {
        let img = image::RgbaImage::from_pixel(10, 10, image::Rgba([0, 0, 0, 255]));
        let l = Layer::from_rgba(&img, -4, 6, 1.0, 8, 8).unwrap();
        assert_eq!((l.x, l.y, l.w, l.h), (0, 6, 6, 2));
        assert!(Layer::from_rgba(&img, 9, 0, 1.0, 8, 8).is_none());
    }

    #[test]
    fn project_duration_and_checks() {
        let mut p: Project = serde_json::from_str(
            r#"{"width":1281,"height":720,"fps":500,
                "video":[{"path":"a.mp4","start":2,"duration":3,"srcIn":0,"z":0}],
                "overlays":[],"regions":[],
                "audio":[{"path":"a.mp4","start":0,"duration":9,"srcIn":0,"volume":1,"fadeIn":0,"fadeOut":0,"pan":0,"eq":[0,0,0],"gate":null}],
                "targetMb":null}"#,
        )
        .unwrap();
        p.validate().unwrap();
        assert_eq!((p.width, p.fps), (1280, 120));
        // The sound runs past the picture: the tail is black.
        assert_eq!(p.duration(), 9.0);
        p.audio.clear();
        assert_eq!(p.duration(), 5.0);
        // Region strength is kept to the editor's range.
        p.regions = serde_json::from_str(r#"[{"kind":"blur","start":0,"duration":1,"x":0,"y":0,"w":1,"h":1,"strength":1e9}]"#).unwrap();
        p.validate().unwrap();
        assert_eq!(p.regions[0].strength, compose_px::MAX_STRENGTH);
        p.regions.clear();
        p.video.clear();
        assert!(p.validate().is_err());
    }

    #[test]
    fn render_job_json_uses_camel_case() {
        let p: Project = serde_json::from_str(
            r#"{"width":1920,"height":1080,"fps":60,
                "video":[
                  {"path":"a.mp4","start":0,"duration":5,"srcIn":1.5,"z":1,"crop":{"x":0.1,"y":0,"w":0.5,"h":1},
                   "flipH":true,"flipV":false,"rot90":270,"scale":0.5,"scaleY":0.25,"angle":30,"cx":0.25,"cy":0.75,"fill":true},
                  {"png":"data:image/png;base64,AAAA","start":0,"duration":5,"srcIn":0,"z":0,"scale":1,"cx":0.5,"cy":0.5},
                  {"path":"b.mp4","start":5,"duration":1,"srcIn":0,"z":0,"crop":null}],
                "overlays":[{"png":"data:,","start":0,"duration":1,"x":0.1,"y":0.2,"opacity":0.5}],
                "regions":[{"kind":"blur","start":0,"duration":2,"x":0.1,"y":0.1,"w":0.2,"h":0.2,"strength":12},
                           {"kind":"pixelate","start":1,"duration":2,"x":0,"y":0,"w":1,"h":1,"strength":16}],
                "audio":[{"path":"m.mp3","start":0,"duration":5,"srcIn":0,"volume":2,"fadeIn":1,"fadeOut":1,
                          "pan":-0.5,"eq":[3,-2,1],"gate":-45}],
                "targetMb":9.5}"#,
        )
        .unwrap();
        let v = &p.video[0];
        assert_eq!((v.z, v.src_in, v.flip_h, v.fill), (1, 1.5, true, true));
        let pose = v.pose();
        assert_eq!(pose.rot90, 270);
        assert_eq!(pose.crop.unwrap().w, 0.5);
        assert_eq!((pose.scale, pose.cx, pose.cy), (0.5, 0.25, 0.75));
        assert_eq!((pose.scale_y, pose.angle), (0.25, 30.0));
        // Without scaleY the height follows the width.
        assert_eq!(p.video[1].pose().scale_y, p.video[1].pose().scale);
        let still = p.video[1].pose();
        assert!(still.is_plain());
        assert!(p.video[2].pose().is_plain());
        assert_eq!(p.draw_order(), vec![1, 2, 0]);
        assert_eq!(p.regions[0].kind, RegionKind::Blur);
        assert_eq!(p.regions[1].kind, RegionKind::Pixelate);
        let a = &p.audio[0];
        assert_eq!((a.pan, a.eq, a.gate), (-0.5, [3.0, -2.0, 1.0], Some(-45.0)));
        assert_eq!(p.target_mb, Some(9.5));
        // Old jobs (no new keys) still parse with defaults.
        let old: Project = serde_json::from_str(
            r#"{"width":1280,"height":720,"fps":30,"video":[{"path":"a.mp4","start":0,"duration":2}],
                "audio":[{"path":"a.mp4","start":0,"duration":2}]}"#,
        )
        .unwrap();
        assert!(old.video[0].pose().is_plain());
        assert!(old.regions.is_empty());
        assert_eq!((old.audio[0].volume, old.audio[0].pan, old.audio[0].gate), (1.0, 0.0, None));
    }

    #[test]
    fn wav_file_round_trip() {
        let opened = std::cell::Cell::new(0);
        let a = item(1.0, 0.25, 0.0, 0.0);
        let mut m = MixStream::new(&[a], 0.5, fake(&opened));
        let dir = std::env::temp_dir().join(format!("lastshot-wav-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("t.wav");
        write_wav(&mut m, &f, &mut |_| ()).unwrap();
        let bytes = std::fs::read(&f).unwrap();
        assert_eq!(bytes.len(), 44 + 24_000 * 4);
        assert_eq!(i16::from_le_bytes([bytes[44], bytes[45]]), (0.25 * 32767.0) as i16);
        assert_eq!(i16::from_le_bytes([bytes[46], bytes[47]]), (0.5 * 32767.0) as i16);
        assert_eq!(i16::from_le_bytes([bytes[44 + 20_000 * 4], bytes[45 + 20_000 * 4]]), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(all(test, windows))]
mod wave_timing {
    use super::*;
    use std::sync::Mutex;

    /// A 70 s stereo WAV whose level climbs from 0.1 to 0.9: the chunked, parallel read must give
    /// the same buckets as the plain read, fill every bucket once, and stop on request.
    #[test]
    fn chunks_in_parallel_match_the_plain_read() {
        let rate = 48_000u32;
        let frames = rate * 70;
        let dir = std::env::temp_dir().join(format!("lastshot-wave-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("ramp.wav");
        let mut bytes = compose_fx::wav_header(frames, rate, 2).to_vec();
        for i in 0..frames {
            let amp = 0.1 + 0.8 * (i as f64 / frames as f64);
            let v = ((i as f64 * 440.0 * std::f64::consts::TAU / rate as f64).sin() * amp * 32767.0) as i16;
            bytes.extend_from_slice(&v.to_le_bytes());
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(&f, &bytes).unwrap();
        let read = |workers: usize| {
            let got = Mutex::new((Vec::<u8>::new(), Vec::<u8>::new(), 0usize, 0usize));
            let started = Mutex::new(None::<(f64, usize)>);
            let rate_b = wave_stream(&f, workers, false, None, &|| None, &|| false, &|r, t| *started.lock().unwrap() = Some((r, t)), &|at, d, m| {
                let mut g = got.lock().unwrap();
                if g.0.len() < at + d.len() {
                    g.0.resize(at + d.len(), 0);
                    g.1.resize(at + d.len(), 0);
                }
                for k in 0..d.len() {
                    // a bucket arrives once (a second arrival would overwrite a real value)
                    assert_eq!(g.0[at + k], 0, "bucket {} twice", at + k);
                    g.0[at + k] = d[k].max(1);
                    g.1[at + k] = m[k];
                }
                g.2 += 1;
            })
            .unwrap();
            let g = got.into_inner().unwrap();
            (rate_b, started.into_inner().unwrap(), g.0, g.1, g.2)
        };
        let (r1, s1, p1, m1, parts1) = read(1);
        let (r3, _, p3, m3, parts3) = read(3);
        assert_eq!(r1, r3);
        assert_eq!(s1.map(|s| s.0), Some(r1));
        assert_eq!(p1.len(), p3.len());
        assert!(p1.len() >= (70.0 * r1) as usize - 1, "{} buckets", p1.len());
        assert!(p1.iter().all(|&v| v > 0), "every bucket is filled");
        let d = p1.iter().zip(&p3).filter(|(a, b)| a != b).count() + m1.iter().zip(&m3).filter(|(a, b)| a != b).count();
        assert!(d <= 6, "{d} buckets differ between one and three readers");
        // Parts are sent on a timer, so three faster readers may send fewer of them.
        assert!(parts1 >= 1 && parts3 >= 1);
        // It climbs: the end is louder than the start.
        let n = p1.len();
        assert!(p1[n - 5] > p1[5] + 100, "{} vs {}", p1[5], p1[n - 5]);
        // A stop request ends it with an error and no more parts after it.
        let stopped = std::sync::atomic::AtomicBool::new(false);
        let parts = std::sync::atomic::AtomicUsize::new(0);
        let r = wave_stream(&f, 2, false, None, &|| None, &|| stopped.load(std::sync::atomic::Ordering::SeqCst), &|_, _| {}, &|_, _, _| {
            parts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        assert!(r.is_err());
        // A part asked for first is read first; the rest follows, and nothing is read twice.
        let asked = std::sync::atomic::AtomicBool::new(false);
        let order = Mutex::new(Vec::<usize>::new());
        let count = Mutex::new(std::collections::HashSet::<usize>::new());
        wave_stream(&f, 1, false, None, &|| if asked.swap(true, std::sync::atomic::Ordering::SeqCst) { None } else { Some(60.0) }, &|| false, &|_, _| {}, &|at, d, _| {
            order.lock().unwrap().push(at);
            for k in 0..d.len() {
                assert!(count.lock().unwrap().insert(at + k), "bucket read twice");
            }
        })
        .unwrap();
        let o = order.into_inner().unwrap();
        assert!(o[0] >= 5900, "first part at {}", o[0]);
        assert!(count.into_inner().unwrap().len() >= 6990);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Run by hand: `LASTSHOT_WAVE_FILE=<media file> cargo test --lib wave_timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn compare_sequential_and_parallel() {
        let Ok(f) = std::env::var("LASTSHOT_WAVE_FILE") else { return };
        let p = Path::new(&f);
        let run = |workers: usize, bg: bool| {
            let t0 = std::time::Instant::now();
            let got = Mutex::new((Vec::<u8>::new(), Vec::<u8>::new()));
            let first = Mutex::new(None::<f64>);
            let rate = wave_stream(p, workers, bg, std::env::var("LASTSHOT_WAVE_HINT").ok().and_then(|v| v.parse().ok()), &|| None, &|| false, &|_, _| {}, &|at, d, m| {
                first.lock().unwrap().get_or_insert(t0.elapsed().as_secs_f64());
                let mut g = got.lock().unwrap();
                if g.0.len() < at + d.len() {
                    g.0.resize(at + d.len(), 0);
                    g.1.resize(at + d.len(), 0);
                }
                g.0[at..at + d.len()].copy_from_slice(d);
                g.1[at..at + m.len()].copy_from_slice(m);
            })
            .unwrap();
            let g = got.into_inner().unwrap();
            println!("workers {workers} bg {bg}: {:.2} s total, first part at {:.2} s, rate {rate}, {} buckets", t0.elapsed().as_secs_f64(), first.lock().unwrap().unwrap_or(-1.0), g.0.len());
            g
        };
        let t0 = std::time::Instant::now();
        let old = audio_wave_until(p, &|| false).unwrap();
        println!("old whole-file call (no bg): {:.2} s, {} buckets", t0.elapsed().as_secs_f64(), old.1.len());
        let t0 = std::time::Instant::now();
        let _ = crate::bg_work::wave_job(|| audio_wave_until(p, &|| false)).unwrap();
        println!("old app path (whole file, background mode): {:.2} s", t0.elapsed().as_secs_f64());
        let a = run(1, false);
        let _ = run(1, true);
        let b = run(3, true);
        let c = run(4, false);
        for (name, x) in [("3 bg", &b), ("4", &c)] {
            let n = a.0.len().min(x.0.len());
            let diff = (0..n).filter(|&i| (a.0[i] as i32 - x.0[i] as i32).abs() > 3 || (a.1[i] as i32 - x.1[i] as i32).abs() > 3).count();
            let big = (0..n).map(|i| (a.0[i] as i32 - x.0[i] as i32).abs()).max().unwrap_or(0);
            println!("{name}: len {} vs seq {}, buckets differing >3: {diff}, max peak diff {big}", x.0.len(), a.0.len());
        }
    }
}
