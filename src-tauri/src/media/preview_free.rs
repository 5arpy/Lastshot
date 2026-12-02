//! The free build's stand-in for Studio's live preview (Lastshot Plus): nobody
//! ever asks for it, so the capture loop never builds a previewer. The real one
//! is the private overlay's `pro/preview.rs`.

#[derive(Default)]
pub struct PreviewShared;

impl PreviewShared {
    pub fn wanted(&self) -> bool {
        false
    }
    pub fn recently_wanted(&self) -> bool {
        false
    }
}

#[cfg(windows)]
pub struct Previewer;

#[cfg(windows)]
impl Previewer {
    pub fn new(
        _device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
        _context: &windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    ) -> Result<Self, String> {
        Err("Studio's preview is part of Lastshot Plus".into())
    }
    pub fn capture(&mut self, _frame: &windows::Win32::Graphics::Direct3D11::ID3D11Texture2D, _shared: &PreviewShared) {}
}
