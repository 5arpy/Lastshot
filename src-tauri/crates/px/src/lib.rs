//! Lastshot's export-side number crunching, kept in its own crate so it can be
//! built at a faster optimisation level than the size-optimised app crate
//! (`[profile.release.package.lastshot-px]` in the app's Cargo.toml): the
//! blurred-fill upscale and the audio time stretch are 2x and 5x slower at
//! `z` (progress/opt-z-measurement.md). Pure functions, no Tauri (the only Windows call is the below-normal export priority).

pub mod compose_fx;
pub mod below_normal;
pub mod compose_px;

#[cfg(test)]
mod bench_util;
