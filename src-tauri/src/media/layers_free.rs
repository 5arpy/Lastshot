//! The free build's stand-in for Studio's layers (Lastshot Plus): the same
//! calls the capture loop makes, drawing nothing. The real renderer is the
//! private overlay's `pro/layers.rs`.

use std::sync::atomic::AtomicI64;
use std::sync::Arc;

#[derive(Default)]
pub struct LayersShared;

impl LayersShared {
    /// The recording's written-time counter (the Plus timer layer reads it).
    pub fn set_timer(&self, _written_hns: Option<Arc<AtomicI64>>) {}
}

#[derive(Default)]
pub struct LayerRenderer;

#[cfg(windows)]
impl LayerRenderer {
    pub fn draw_on(
        &mut self,
        _device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
        _context: &windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
        _target: &windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
        _shared: &LayersShared,
    ) {
    }
}
