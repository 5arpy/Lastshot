//! Media subsystem: capture, encode, buffer, mux, trim.

pub mod audio;
pub mod compose;
// The export maths (pictures, effects, time stretch) is the `lastshot-px` crate,
// built at a faster opt-level than the size-optimised app (Cargo.toml).
pub use lastshot_px::{compose_fx, compose_px};
pub use lastshot_px::below_normal;
pub mod compositor;
pub mod disk_ring;
pub mod sleep_watch;
pub mod container;
pub mod cursor;
pub mod h264tags;
// Studio's layers, webcam and live preview are Lastshot Plus (the private
// overlay `pro/`): the free build compiles the no-op stand-ins instead, with the
// same calls, so the capture loop is the same code in both builds.
#[cfg(feature = "pro")]
#[path = "../pro/layers.rs"]
pub mod layers;
#[cfg(not(feature = "pro"))]
#[path = "layers_free.rs"]
pub mod layers;
pub mod library;
#[cfg(feature = "pro")]
#[path = "../pro/preview.rs"]
pub mod preview;
#[cfg(not(feature = "pro"))]
#[path = "preview_free.rs"]
pub mod preview;
pub mod mixer;
pub(crate) mod mftracks;
pub mod procaudio;
pub mod rebuild;
pub mod recorder;
pub mod replay_status;
pub mod ring_budget;
pub mod selfcheck;
pub mod shrink;
#[cfg(all(test, windows, not(feature = "headless-sim")))]
mod shrink_verify;
mod tracks_check;
pub mod tap;
pub mod voice;
pub mod watchdog;
#[cfg(feature = "pro")]
#[path = "../pro/webcam.rs"]
pub mod webcam;
pub mod wincap;
pub mod winvis;

pub use library::{ClipMetadata, TrimResult};
pub use recorder::{
    CaptureEngine, CaptureSource, ClipWriteResult, Codec, EncoderInfo, EncoderVendor, EngineState, EngineStats,
    MonitorInfo, RecorderConfig, RecorderError,
};
