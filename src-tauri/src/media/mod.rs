//! Media subsystem: capture, encode, buffer, mux, trim.

pub mod audio;
pub mod compose;
pub mod compose_fx;
pub mod compose_px;
pub mod compositor;
pub mod container;
pub mod cursor;
pub mod h264tags;
pub mod layers;
pub mod library;
pub mod preview;
pub mod procaudio;
pub mod rebuild;
pub mod recorder;
pub mod replay_status;
pub mod ring_budget;
pub mod selfcheck;
pub mod shrink;
#[cfg(all(test, windows, not(feature = "headless-sim")))]
mod shrink_verify;
pub mod tap;
pub mod voice;
pub mod watchdog;
pub mod webcam;
pub mod wincap;
pub mod winvis;

pub use library::{ClipMetadata, TrimResult};
pub use recorder::{
    CaptureEngine, CaptureSource, ClipWriteResult, Codec, EncoderInfo, EncoderVendor, EngineState, EngineStats,
    MonitorInfo, RecorderConfig, RecorderError,
};
