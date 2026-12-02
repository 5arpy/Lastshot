//! Can a window of ours be seen on a screen right now? Asked at a hub (or
//! snip) key press over a game Windows calls "exclusive full screen", and
//! answered by ground truth, never by a sign that usually goes with it.
//!
//! The old answer ("desktop duplication still delivers frames, so the screen
//! is composed and our window shows") was wrong: duplication keeps giving the
//! game's frames in true exclusive full screen and in independent flip, while
//! nothing of ours is drawn (2026-11-30: the hub was invisible over
//! Aimbeast, QUNS 3, yet its input window took the clicks).
//!
//! The check: a small marker window of ours (12 px, magenta with a green
//! centre, topmost, never activated, click-through, NOT kept out of
//! captures) goes in a corner of the game's screen, and the screen's own
//! duplicated picture is searched for it:
//! - the replay's frames when it duplicates that screen (two duplications of
//!   one output in one process are refused), read on its capture thread;
//! - else one short duplication of our own.
//!
//! Seen: the screen is composed, our windows show (the live hub). Not seen
//! in the frames that came after a short grace: the hub runs on its keys
//! (nothing of ours takes a click). No frame at all in 250 ms (a still
//! scene) or a failure: no sure answer, the hub runs on its keys this time
//! and the screen is checked again soon. 8-bit and HDR (scRGB float)
//! pictures are read. The marker takes itself down after 1.5 s whatever
//! happens to the check.
//! The marker is a concentric pattern looked for in all four corners of
//! the picture, so a rotated screen or a game's own display mode does not
//! matter. It goes the moment it is seen: about 1 to 3 frames of a 12 px
//! corner square in a recording when the screen is composed, none when it
//! is not (nothing is composed then).
//!
//! Test copies never show the marker or duplicate the screen: the answer
//! comes from `LASTSHOT_TEST_HUB_SEEN` ("0": not seen; anything else, or
//! unset: seen).

/// The marker's side (physical pixels).
pub(crate) const MARKER: u32 = 12;
/// Its magenta ring's width; the centre square (4..8) is green.
const RING: u32 = 4;
/// Frames that come this soon after the marker shows may still be from
/// before it was composed (a game leaving independent flip takes a frame or
/// two): only later ones can say "not seen".
pub(crate) const GRACE_MS: u32 = 80;
/// Later frames without the marker that settle "not seen".
const LATE_FRAMES: usize = 2;
/// The longest a check waits for frames.
pub(crate) const LIMIT_MS: u32 = 250;

/// What a check found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Seen {
    /// The marker was in the screen's picture `ms` after it showed, in frame
    /// number `frames`.
    Yes { ms: u32, frames: u32 },
    /// Frames came (after the grace too), none with the marker.
    No { ms: u32, frames: u32 },
    /// No frame came in time (a paused game in exclusive full screen
    /// presents nothing, and nothing of ours is composed).
    NoFrame { ms: u32 },
    /// The check could not run (duplication refused or lost, no marker).
    Failed(String),
}

impl Seen {
    /// Only a marker that was seen means our windows show.
    pub(crate) fn visible(&self) -> bool {
        matches!(self, Seen::Yes { .. })
    }

    pub(crate) fn describe(&self) -> String {
        match self {
            Seen::Yes { ms, frames } => format!("marker seen after {ms} ms (frame {frames})"),
            Seen::No { ms, frames } => format!("marker not in {frames} frames over {ms} ms"),
            Seen::NoFrame { ms } => format!("no frame of that screen in {ms} ms"),
            Seen::Failed(e) => format!("could not check ({e})"),
        }
    }
}

/// A check's answer with where it came from, for the log.
#[derive(Debug, Clone)]
pub(crate) struct Look {
    pub seen: Seen,
    /// "the replay's capture", "own duplication", "test".
    pub via: &'static str,
    /// How long the marker was on the screen.
    pub marker_ms: u32,
}

/// Pure: the frames so far (ms after the marker showed, marker in it) and
/// the time now (ms after it showed): the answer, once there is one.
pub(crate) fn judge(frames: &[(u32, bool)], now_ms: u32) -> Option<Seen> {
    if let Some(i) = frames.iter().position(|f| f.1) {
        return Some(Seen::Yes { ms: frames[i].0, frames: i as u32 + 1 });
    }
    let late = frames.iter().filter(|f| f.0 >= GRACE_MS).count();
    if late >= LATE_FRAMES {
        return Some(Seen::No { ms: now_ms, frames: frames.len() as u32 });
    }
    if now_ms >= LIMIT_MS {
        return Some(if frames.is_empty() { Seen::NoFrame { ms: now_ms } } else { Seen::No { ms: now_ms, frames: frames.len() as u32 } });
    }
    None
}

/// The marker's colour at (x, y) inside it, as (r, g, b): a magenta ring
/// round a green centre (the same from every side: rotation-proof).
pub(crate) fn marker_rgb(x: u32, y: u32) -> (u8, u8, u8) {
    let inner = |v: u32| (RING..MARKER - RING).contains(&v);
    if inner(x) && inner(y) {
        (0, 255, 0)
    } else {
        (255, 0, 255)
    }
}

/// Clearly magenta (red and blue well above green), with room for HDR and a
/// dimmed SDR white.
fn magenta(r: u8, g: u8, b: u8) -> bool {
    r >= 120 && b >= 120 && (g as u16) + 70 <= r.min(b) as u16
}

fn green(r: u8, g: u8, b: u8) -> bool {
    g >= 120 && (r as u16) + 70 <= g as u16 && (b as u16) + 70 <= g as u16
}

/// Pure: whether the marker is in a MARKER x MARKER block of BGRA pixels
/// that starts at pixel column `x0` of rows `pitch` bytes long. Points well
/// inside each colour are tested, so a pixel of misplacement still counts.
pub(crate) fn marker_in(px: &[u8], pitch: usize, x0: usize) -> bool {
    let at = |x: u32, y: u32| -> Option<(u8, u8, u8)> {
        let i = y as usize * pitch + (x0 + x as usize) * 4;
        let p = px.get(i..i + 3)?;
        Some((p[2], p[1], p[0]))
    };
    let far = MARKER - 2;
    let ring = [(1, 1), (far, 1), (1, far), (far, far), (MARKER / 2, 1), (1, MARKER / 2)];
    let centre = [(5, 5), (6, 6), (5, 6), (6, 5)];
    ring.iter().all(|&(x, y)| at(x, y).is_some_and(|(r, g, b)| magenta(r, g, b))) && centre.iter().all(|&(x, y)| at(x, y).is_some_and(|(r, g, b)| green(r, g, b)))
}

/// Pure: an IEEE half float.
fn half(bits: u16) -> f32 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = (bits >> 10 & 0x1f) as i32;
    let frac = (bits & 0x3ff) as f32;
    sign * match exp {
        0 => frac * 2f32.powi(-24),
        31 => f32::INFINITY,
        e => (1.0 + frac / 1024.0) * 2f32.powi(e - 15),
    }
}

/// Pure: an HDR screen's picture (R16G16B16A16 float, scRGB: linear, 1.0 =
/// SDR black-to-white at 80 nits, an SDR white often 2 or more) as 8-bit
/// BGRA, `w` x `h` pixels from rows `pitch` bytes long. Our marker is SDR
/// content: its magenta and green come out full, as on an SDR screen.
pub(crate) fn fp16_to_bgra8(px: &[u8], pitch: usize, w: usize, h: usize) -> Vec<u8> {
    let c8 = |i: usize| -> u8 {
        let v = px.get(i..i + 2).map_or(0.0, |b| half(u16::from_le_bytes([b[0], b[1]])));
        let v = if v.is_nan() { 0.0 } else { v.clamp(0.0, 1.0) };
        (v.powf(1.0 / 2.2) * 255.0).round() as u8
    };
    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let i = y * pitch + x * 8;
            let o = (y * w + x) * 4;
            out[o] = c8(i + 4);
            out[o + 1] = c8(i + 2);
            out[o + 2] = c8(i);
            out[o + 3] = 255;
        }
    }
    out
}

/// Pure: the four corner blocks of a `w` x `h` picture (their top-left
/// corners). None when the picture is smaller than the marker.
pub(crate) fn corner_boxes(w: u32, h: u32) -> Option<[(u32, u32); 4]> {
    (w >= MARKER && h >= MARKER).then(|| [(0, 0), (w - MARKER, 0), (0, h - MARKER), (w - MARKER, h - MARKER)])
}

/// Where the marker goes on a screen (left, top, right, bottom): its
/// bottom-right corner, as (x, y) of the marker's top-left pixel.
pub(crate) fn marker_place(screen: (i32, i32, i32, i32)) -> (i32, i32) {
    (screen.2 - MARKER as i32, screen.3 - MARKER as i32)
}

/// Test copies: the made-up answer (never a marker, never a duplication).
fn test_answer() -> Option<Look> {
    let test = crate::startup::test_offscreen() || std::env::var_os("LASTSHOT_TEST_SCREEN").is_some() || std::env::var_os("LASTSHOT_TEST_FULLSCREEN").is_some();
    if !test {
        return None;
    }
    std::thread::sleep(std::time::Duration::from_millis(30));
    let seen = match std::env::var("LASTSHOT_TEST_HUB_SEEN").as_deref() {
        Ok("0") => Seen::No { ms: 30, frames: 3 },
        _ => Seen::Yes { ms: 30, frames: 1 },
    };
    Some(Look { seen, via: "test", marker_ms: 0 })
}

/// Blocking (call it on a worker below normal priority): shows the marker on
/// `screen` (left, top, right, bottom), looks for it, takes it down.
pub(crate) fn check(screen: (i32, i32, i32, i32)) -> Look {
    if let Some(l) = test_answer() {
        return l;
    }
    imp::check(screen)
}

/// The replay's capture thread, for every frame it acquires: one cheap
/// atomic read unless a check asks for that screen.
#[cfg(windows)]
pub(crate) fn on_replay_frame(
    device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
    context: &windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    tex: &windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    screen: (i32, i32, i32, i32),
) {
    imp::on_replay_frame(device, context, tex, screen);
}

#[cfg(windows)]
mod imp {
    use super::{judge, marker_in, marker_place, marker_rgb, corner_boxes, Look, Seen, LIMIT_MS, MARKER, RING};
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    use windows::core::{w, Interface, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HMODULE, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_B8G8R8A8_UNORM_SRGB, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput1, IDXGIResource, DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    };
    use windows::Win32::Graphics::Gdi::{BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, UpdateWindow, PAINTSTRUCT};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW, PostQuitMessage, RegisterClassW,
        SetLayeredWindowAttributes, SetWindowPos, TranslateMessage, HTTRANSPARENT, HWND_TOPMOST, LWA_ALPHA, MA_NOACTIVATE, MSG, SWP_NOACTIVATE,
        SetTimer, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, WM_CLOSE, WM_DESTROY, WM_TIMER, WM_ERASEBKGND, WM_MOUSEACTIVATE, WM_NCHITTEST, WM_PAINT, WNDCLASSW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    const CLASS: PCWSTR = w!("LastshotSeenMarker");

    /// 0x00BBGGRR from the pure pattern.
    fn colorref((r, g, b): (u8, u8, u8)) -> COLORREF {
        COLORREF((b as u32) << 16 | (g as u32) << 8 | r as u32)
    }

    unsafe fn paint(hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut ps);
        let m = MARKER as i32;
        let r = RING as i32;
        let ring = CreateSolidBrush(colorref(marker_rgb(0, 0)));
        let centre = CreateSolidBrush(colorref(marker_rgb(RING, RING)));
        FillRect(dc, &RECT { left: 0, top: 0, right: m, bottom: m }, ring);
        FillRect(dc, &RECT { left: r, top: r, right: m - r, bottom: m - r }, centre);
        let _ = DeleteObject(ring);
        let _ = DeleteObject(centre);
        let _ = EndPaint(hwnd, &ps);
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            // Its own end, whatever happens to the check: it never outlives
            // MARKER_MAX_MS on screen.
            WM_CLOSE | WM_TIMER => {
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// The longest the marker can be on screen: it takes itself down then,
    /// even if nobody asks it to (a check stuck or gone).
    const MARKER_MAX_MS: u32 = 1500;

    /// Between `show_at` and its thread: the window it made, or that
    /// `show_at` gave up waiting (the thread then takes its window down
    /// itself, at once).
    #[derive(Default)]
    struct Slot {
        hwnd: isize,
        abandoned: bool,
    }

    /// The marker on screen, on a thread of its own (its messages); it goes
    /// when dropped, or by itself after MARKER_MAX_MS.
    struct Marker {
        hwnd: isize,
        thread: Option<std::thread::JoinHandle<()>>,
        shown: Instant,
    }

    impl Marker {
        fn show(screen: (i32, i32, i32, i32)) -> Result<Marker, String> {
            let (x, y) = marker_place(screen);
            Self::show_at(x, y)
        }

        fn show_at(x: i32, y: i32) -> Result<Marker, String> {
            let (tx, rx) = std::sync::mpsc::channel::<Result<(isize, Instant), String>>();
            let slot = std::sync::Arc::new(Mutex::new(Slot::default()));
            let theirs = slot.clone();
            let thread = std::thread::Builder::new()
                .name("seen-marker".into())
                .spawn(move || unsafe {
                    let Ok(module) = GetModuleHandleW(None) else {
                        let _ = tx.send(Err("no module handle".into()));
                        return;
                    };
                    static REGISTERED: std::sync::Once = std::sync::Once::new();
                    REGISTERED.call_once(|| {
                        let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
                        RegisterClassW(&class);
                    });
                    let m = MARKER as i32;
                    let hwnd = match CreateWindowExW(
                        WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                        CLASS,
                        w!("Lastshot screen check"),
                        WS_POPUP,
                        x,
                        y,
                        m,
                        m,
                        None,
                        None,
                        module,
                        None,
                    ) {
                        Ok(h) => h,
                        Err(e) => {
                            let _ = tx.send(Err(format!("the marker window could not be made: {e}")));
                            return;
                        }
                    };
                    // Given up on already: down at once, never shown.
                    {
                        let mut s = theirs.lock();
                        if s.abandoned {
                            let _ = DestroyWindow(hwnd);
                            return;
                        }
                        s.hwnd = hwnd.0 as isize;
                    }
                    // Its own end comes first: whatever follows, it goes.
                    SetTimer(hwnd, 1, MARKER_MAX_MS, None);
                    // Opaque, yet click-through (layered + transparent).
                    let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
                    // Shown without the activation, painted at once.
                    let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
                    let _ = UpdateWindow(hwnd);
                    if tx.send(Ok((hwnd.0 as isize, Instant::now()))).is_err() {
                        // Nobody waits for it any more: down at once.
                        let _ = DestroyWindow(hwnd);
                        return;
                    }
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                })
                .map_err(|e| e.to_string())?;
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(Ok((hwnd, shown))) => Ok(Marker { hwnd, thread: Some(thread), shown }),
                Ok(Err(e)) => Err(e),
                Err(_) => {
                    // Given up: a window made since (its "up" unread) is
                    // asked to go; one made later goes by itself (the slot
                    // says so), and every one goes after MARKER_MAX_MS.
                    let mut s = slot.lock();
                    s.abandoned = true;
                    if s.hwnd != 0 {
                        unsafe {
                            let _ = PostMessageW(HWND(s.hwnd as _), WM_CLOSE, WPARAM(0), LPARAM(0));
                        }
                    }
                    Err("the marker window did not come up in time".into())
                }
            }
        }
    }

    impl Drop for Marker {
        fn drop(&mut self) {
            // Only while its thread runs: a marker that took itself down
            // (MARKER_MAX_MS) left a handle Windows may give to another
            // window.
            if self.thread.as_ref().is_some_and(|t| !t.is_finished()) {
                unsafe {
                    let _ = PostMessageW(HWND(self.hwnd as _), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(t) = self.thread.take() {
                let until = Instant::now() + Duration::from_millis(300);
                while !t.is_finished() && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(2));
                }
                if t.is_finished() {
                    let _ = t.join();
                } else {
                    log::warn!("[snip] the screen check's marker did not close in 300 ms");
                }
            }
        }
    }

    /// Copies the four corners of `tex` and says whether the marker is in
    /// one of them. A few hundred bytes read back, on the caller's context.
    fn corners(device: &ID3D11Device, context: &ID3D11DeviceContext, tex: &ID3D11Texture2D) -> Result<bool, String> {
        unsafe {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut d);
            let fp16 = d.Format == DXGI_FORMAT_R16G16B16A16_FLOAT;
            if !fp16 && d.Format != DXGI_FORMAT_B8G8R8A8_UNORM && d.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB {
                return Err(format!("the screen's picture is in format {}", d.Format.0));
            }
            let Some(boxes) = corner_boxes(d.Width, d.Height) else { return Err("the screen's picture is too small".into()) };
            let sd = D3D11_TEXTURE2D_DESC {
                Width: MARKER * 4,
                Height: MARKER,
                MipLevels: 1,
                ArraySize: 1,
                Format: d.Format,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut stage: Option<ID3D11Texture2D> = None;
            device.CreateTexture2D(&sd, None, Some(&mut stage)).map_err(|e| e.message().to_string())?;
            let stage = stage.ok_or("no staging texture")?;
            for (i, (x, y)) in boxes.iter().enumerate() {
                let b = D3D11_BOX { left: *x, top: *y, front: 0, right: x + MARKER, bottom: y + MARKER, back: 1 };
                context.CopySubresourceRegion(&stage, 0, i as u32 * MARKER, 0, 0, tex, 0, Some(&b));
            }
            let mut m = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&stage, 0, D3D11_MAP_READ, 0, Some(&mut m)).map_err(|e| e.message().to_string())?;
            let pitch = m.RowPitch as usize;
            let px = std::slice::from_raw_parts(m.pData as *const u8, pitch * MARKER as usize);
            let seen = if fp16 {
                let w = MARKER as usize * 4;
                let px = super::fp16_to_bgra8(px, pitch, w, MARKER as usize);
                (0..4).any(|i| marker_in(&px, w * 4, i * MARKER as usize))
            } else {
                (0..4).any(|i| marker_in(px, pitch, i * MARKER as usize))
            };
            context.Unmap(&stage, 0);
            Ok(seen)
        }
    }

    #[cfg(test)]
    pub(super) fn corners_for_test(device: &ID3D11Device, context: &ID3D11DeviceContext, tex: &ID3D11Texture2D) -> Result<bool, String> {
        corners(device, context, tex)
    }

    /// Makes the marker at (x, y) and takes it down: true when both worked
    /// and its thread ended.
    #[cfg(test)]
    pub(super) fn marker_for_test(x: i32, y: i32) -> bool {
        let Ok(mut m) = Marker::show_at(x, y) else { return false };
        let t = m.thread.take();
        unsafe {
            let _ = PostMessageW(HWND(m.hwnd as _), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let Some(t) = t else { return false };
        let until = Instant::now() + Duration::from_millis(1000);
        while !t.is_finished() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(2));
        }
        t.is_finished()
    }

    /// Makes the marker at (x, y) and lets it be: true when it took itself
    /// down (its thread ended) in time.
    #[cfg(test)]
    pub(super) fn marker_ends_alone_for_test(x: i32, y: i32) -> bool {
        let Ok(mut m) = Marker::show_at(x, y) else { return false };
        let Some(t) = m.thread.take() else { return false };
        drop(m);
        let until = Instant::now() + Duration::from_millis(MARKER_MAX_MS as u64 + 1500);
        while !t.is_finished() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        t.is_finished()
    }

    // ------------------------------------------------ through the replay

    struct Ask {
        screen: (i32, i32, i32, i32),
        shown: Instant,
        frames: Vec<(u32, bool)>,
        failed: Option<String>,
    }
    static ASK: Mutex<Option<Ask>> = Mutex::new(None);
    static ASKED: AtomicBool = AtomicBool::new(false);

    pub(super) fn on_replay_frame(device: &ID3D11Device, context: &ID3D11DeviceContext, tex: &ID3D11Texture2D, screen: (i32, i32, i32, i32)) {
        if !ASKED.load(Ordering::Acquire) {
            return;
        }
        let shown = match ASK.lock().as_ref() {
            Some(a) if a.screen == screen && a.failed.is_none() && a.frames.len() < 64 => a.shown,
            _ => return,
        };
        let r = corners(device, context, tex);
        let ms = shown.elapsed().as_millis() as u32;
        if let Some(a) = ASK.lock().as_mut() {
            match r {
                Ok(seen) => a.frames.push((ms, seen)),
                Err(e) => a.failed = Some(e),
            }
        }
    }

    /// Ends the replay's part of a check however it ends (a panic too): the
    /// capture thread is never left looking at its frames.
    struct Unask;
    impl Drop for Unask {
        fn drop(&mut self) {
            ASKED.store(false, Ordering::Release);
            *ASK.lock() = None;
        }
    }

    fn via_replay(screen: (i32, i32, i32, i32), shown: Instant) -> Seen {
        let _unask = Unask;
        *ASK.lock() = Some(Ask { screen, shown, frames: Vec::new(), failed: None });
        ASKED.store(true, Ordering::Release);
        let seen = loop {
            std::thread::sleep(Duration::from_millis(4));
            let ms = shown.elapsed().as_millis() as u32;
            let g = ASK.lock();
            let Some(a) = g.as_ref() else { break Seen::Failed("the check was dropped".into()) };
            if let Some(e) = a.failed.clone() {
                break Seen::Failed(e);
            }
            if let Some(v) = judge(&a.frames, ms) {
                break v;
            }
        };
        seen
    }

    // ------------------------------------------- one duplication of our own

    fn via_own(screen: (i32, i32, i32, i32), shown: Instant) -> Seen {
        unsafe {
            let factory: IDXGIFactory1 = match CreateDXGIFactory1() {
                Ok(f) => f,
                Err(e) => return Seen::Failed(format!("no DXGI factory: {e}")),
            };
            let mut i = 0;
            loop {
                let adapter = match factory.EnumAdapters1(i) {
                    Ok(a) => a,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => return Seen::Failed("that screen's output was not found".into()),
                    Err(e) => return Seen::Failed(format!("adapters: {e}")),
                };
                i += 1;
                let mut j = 0;
                while let Ok(output) = adapter.EnumOutputs(j) {
                    j += 1;
                    let Ok(d) = output.GetDesc() else { continue };
                    let c = d.DesktopCoordinates;
                    if (c.left, c.top, c.right, c.bottom) != screen {
                        continue;
                    }
                    let mut device: Option<ID3D11Device> = None;
                    let mut context: Option<ID3D11DeviceContext> = None;
                    if let Err(e) = D3D11CreateDevice(
                        &adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                        Some(&[D3D_FEATURE_LEVEL_11_0]),
                        D3D11_SDK_VERSION,
                        Some(&mut device),
                        None,
                        Some(&mut context),
                    ) {
                        return Seen::Failed(format!("no device: {e}"));
                    }
                    let (Some(device), Some(context)) = (device, context) else { return Seen::Failed("no device".into()) };
                    let out1: IDXGIOutput1 = match output.cast() {
                        Ok(o) => o,
                        Err(e) => return Seen::Failed(format!("no duplication interface: {e}")),
                    };
                    let dup = match out1.DuplicateOutput(&device) {
                        Ok(d) => d,
                        Err(e) => return Seen::Failed(format!("duplication refused: {e}")),
                    };
                    let mut frames: Vec<(u32, bool)> = Vec::new();
                    loop {
                        let ms = shown.elapsed().as_millis() as u32;
                        if let Some(v) = judge(&frames, ms) {
                            return v;
                        }
                        let wait = LIMIT_MS.saturating_sub(ms).clamp(1, 20);
                        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
                        let mut res: Option<IDXGIResource> = None;
                        match dup.AcquireNextFrame(wait, &mut info, &mut res) {
                            Ok(()) => {
                                let r = res.and_then(|r| r.cast::<ID3D11Texture2D>().ok()).map(|t| corners(&device, &context, &t));
                                let _ = dup.ReleaseFrame();
                                match r {
                                    Some(Ok(seen)) => frames.push((shown.elapsed().as_millis() as u32, seen)),
                                    Some(Err(e)) => return Seen::Failed(e),
                                    None => {}
                                }
                            }
                            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {}
                            Err(e) => return Seen::Failed(format!("duplication lost: {e}")),
                        }
                    }
                }
            }
        }
    }

    pub(super) fn check(screen: (i32, i32, i32, i32)) -> Look {
        let marker = match Marker::show(screen) {
            Ok(m) => m,
            Err(e) => return Look { seen: Seen::Failed(e), via: "no marker", marker_ms: 0 },
        };
        let shown = marker.shown;
        let replay = crate::media::recorder::duplicating(screen);
        let seen = if replay { via_replay(screen, shown) } else { via_own(screen, shown) };
        let marker_ms = shown.elapsed().as_millis() as u32;
        drop(marker);
        Look { seen, via: if replay { "the replay's capture" } else { "own duplication" }, marker_ms }
    }
}

#[cfg(all(test, windows))]
mod gpu_tests {
    //! The read-back on a real D3D11 device (WARP, the software rasteriser:
    //! no GPU, no screen, nothing captured), and the marker window made and
    //! taken down far off every screen.
    use super::{marker_rgb, MARKER};
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_WARP;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA,
        D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC};

    fn warp() -> (ID3D11Device, ID3D11DeviceContext) {
        let mut d = None;
        let mut c = None;
        unsafe {
            D3D11CreateDevice(None, D3D_DRIVER_TYPE_WARP, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut d), None, Some(&mut c)).unwrap();
        }
        (d.unwrap(), c.unwrap())
    }

    /// A `w` x `h` screen picture on the device, the marker at `at`.
    fn screen(dev: &ID3D11Device, w: u32, h: u32, at: Option<(u32, u32)>) -> ID3D11Texture2D {
        let mut px = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                let (r, g, b) = match at {
                    Some((mx, my)) if (mx..mx + MARKER).contains(&x) && (my..my + MARKER).contains(&y) => marker_rgb(x - mx, y - my),
                    _ => (40, 90, 160),
                };
                px.extend_from_slice(&[b, g, r, 255]);
            }
        }
        texture(dev, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, &px, w * 4)
    }

    /// A half float (normal numbers and 0 only: enough for test colours).
    fn to_half(v: f32) -> u16 {
        if v == 0.0 {
            return 0;
        }
        let b = v.to_bits();
        let exp = ((b >> 23) & 0xff) as i32 - 127 + 15;
        ((b >> 16) & 0x8000) as u16 | ((exp as u16) << 10) | ((b >> 13) & 0x3ff) as u16
    }

    /// The same, as an HDR screen's picture (scRGB float): the marker's SDR
    /// colours at an SDR white of 200 nits (2.5), a dark blue game round it.
    fn hdr_screen(dev: &ID3D11Device, w: u32, h: u32, at: Option<(u32, u32)>) -> ID3D11Texture2D {
        let mut px = Vec::with_capacity((w * h * 8) as usize);
        for y in 0..h {
            for x in 0..w {
                let (r, g, b) = match at {
                    Some((mx, my)) if (mx..mx + MARKER).contains(&x) && (my..my + MARKER).contains(&y) => {
                        let (r, g, b) = marker_rgb(x - mx, y - my);
                        (r as f32 / 255.0 * 2.5, g as f32 / 255.0 * 2.5, b as f32 / 255.0 * 2.5)
                    }
                    _ => (0.02, 0.1, 0.35),
                };
                for c in [r, g, b, 1.0] {
                    px.extend_from_slice(&to_half(c).to_le_bytes());
                }
            }
        }
        texture(dev, w, h, DXGI_FORMAT_R16G16B16A16_FLOAT, &px, w * 8)
    }

    fn texture(dev: &ID3D11Device, w: u32, h: u32, format: DXGI_FORMAT, px: &[u8], pitch: u32) -> ID3D11Texture2D {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let data = D3D11_SUBRESOURCE_DATA { pSysMem: px.as_ptr() as *const _, SysMemPitch: pitch, SysMemSlicePitch: 0 };
        let mut t = None;
        unsafe { dev.CreateTexture2D(&desc, Some(&data), Some(&mut t)).unwrap() };
        t.unwrap()
    }

    #[test]
    fn the_gpu_read_back_finds_the_marker_in_each_corner_only() {
        let (dev, ctx) = warp();
        // An odd size (the row pitch is not the width) and a full HD one.
        for (w, h) in [(333u32, 201u32), (1920, 1080)] {
            for at in [(0, 0), (w - MARKER, 0), (0, h - MARKER), (w - MARKER, h - MARKER)] {
                let t = screen(&dev, w, h, Some(at));
                assert_eq!(super::imp::corners_for_test(&dev, &ctx, &t), Ok(true), "{w}x{h} at {at:?}");
            }
            assert_eq!(super::imp::corners_for_test(&dev, &ctx, &screen(&dev, w, h, None)), Ok(false));
            assert_eq!(super::imp::corners_for_test(&dev, &ctx, &screen(&dev, w, h, Some((w / 2, h / 2)))), Ok(false));
        }
    }

    #[test]
    fn an_hdr_screen_is_read_too() {
        let (dev, ctx) = warp();
        let (w, h) = (333u32, 201u32);
        for at in [(0, 0), (w - MARKER, h - MARKER)] {
            assert_eq!(super::imp::corners_for_test(&dev, &ctx, &hdr_screen(&dev, w, h, Some(at))), Ok(true), "at {at:?}");
        }
        assert_eq!(super::imp::corners_for_test(&dev, &ctx, &hdr_screen(&dev, w, h, None)), Ok(false));
    }

    #[test]
    fn the_marker_window_comes_and_goes_off_every_screen() {
        for _ in 0..3 {
            assert!(super::imp::marker_for_test(-32000, -32000), "made and closed in time");
        }
        // Nobody takes it down (a check stuck or gone): it goes by itself.
        assert!(super::imp::marker_ends_alone_for_test(-32000, -32000), "took itself down");
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{Look, Seen};
    pub(super) fn check(_screen: (i32, i32, i32, i32)) -> Look {
        Look { seen: Seen::Failed("not on Windows".into()), via: "none", marker_ms: 0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A row-major BGRA picture `w` x `h` filled with `bg`, the marker drawn
    /// (pattern rotated `turns` quarter turns) at (mx, my), each colour
    /// scaled by `gain` (HDR, a dimmed SDR white).
    fn picture(w: u32, h: u32, bg: (u8, u8, u8), at: Option<(u32, u32)>, gain: f32) -> Vec<u8> {
        let mut v = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                let (r, g, b) = match at {
                    Some((mx, my)) if (mx..mx + MARKER).contains(&x) && (my..my + MARKER).contains(&y) => marker_rgb(x - mx, y - my),
                    _ => bg,
                };
                let s = |c: u8| (c as f32 * gain).round() as u8;
                v.extend_from_slice(&[s(b), s(g), s(r), 255]);
            }
        }
        v
    }

    /// The corner blocks of a picture, side by side, as the GPU copy makes them.
    fn corners_of(px: &[u8], w: u32, h: u32) -> (Vec<u8>, usize) {
        let boxes = corner_boxes(w, h).unwrap();
        let pitch = (MARKER * 4 * 4) as usize;
        let mut out = vec![0u8; pitch * MARKER as usize];
        for (i, (bx, by)) in boxes.iter().enumerate() {
            for y in 0..MARKER {
                for x in 0..MARKER {
                    let s = (((by + y) * w + bx + x) * 4) as usize;
                    let d = y as usize * pitch + (i * MARKER as usize + x as usize) * 4;
                    out[d..d + 4].copy_from_slice(&px[s..s + 4]);
                }
            }
        }
        (out, pitch)
    }

    fn found(px: &[u8], w: u32, h: u32) -> bool {
        let (c, pitch) = corners_of(px, w, h);
        (0..4).any(|i| marker_in(&c, pitch, i * MARKER as usize))
    }

    #[test]
    fn the_marker_is_found_in_any_corner_and_only_there() {
        let (w, h) = (64, 40);
        for at in [(0, 0), (w - MARKER, 0), (0, h - MARKER), (w - MARKER, h - MARKER)] {
            assert!(found(&picture(w, h, (30, 30, 30), Some(at), 1.0), w, h), "corner {at:?}");
        }
        // Nowhere, or in the middle of the screen: not seen.
        assert!(!found(&picture(w, h, (30, 30, 30), None, 1.0), w, h));
        assert!(!found(&picture(w, h, (30, 30, 30), Some((20, 14)), 1.0), w, h));
    }

    #[test]
    fn a_game_in_the_marker_colours_is_not_the_marker() {
        let (w, h) = (48, 48);
        // A magenta or a green game screen has no ring round a centre.
        assert!(!found(&picture(w, h, (255, 0, 255), None, 1.0), w, h));
        assert!(!found(&picture(w, h, (0, 255, 0), None, 1.0), w, h));
        assert!(!found(&picture(w, h, (255, 255, 255), None, 1.0), w, h));
        assert!(!found(&picture(w, h, (0, 0, 0), None, 1.0), w, h));
    }

    #[test]
    fn hdr_and_a_dimmed_white_still_show_the_marker() {
        let (w, h) = (40, 30);
        assert!(found(&picture(w, h, (10, 10, 10), Some((w - MARKER, h - MARKER)), 0.6), w, h));
        // Too dark to tell from a game: not claimed.
        assert!(!found(&picture(w, h, (10, 10, 10), Some((w - MARKER, h - MARKER)), 0.3), w, h));
    }

    #[test]
    fn half_floats_read_as_they_should() {
        assert_eq!(half(0x0000), 0.0);
        assert_eq!(half(0x3c00), 1.0);
        assert_eq!(half(0x4100), 2.5);
        assert_eq!(half(0xbc00), -1.0);
        assert!(half(0x0001) > 0.0 && half(0x0001) < 1e-6);
        // scRGB: SDR magenta at 200 nits and a negative (wide gamut) blue
        // read as full magenta; black stays black.
        let px: Vec<u8> = [0x4100u16, 0x0000, 0x4100, 0x3c00, 0x0000, 0x0000, 0xbc00, 0x3c00].iter().flat_map(|v| v.to_le_bytes()).collect();
        let out = fp16_to_bgra8(&px, 16, 2, 1);
        assert_eq!(&out[0..4], &[255, 0, 255, 255]);
        assert_eq!(&out[4..8], &[0, 0, 0, 255]);
    }

    #[test]
    fn a_pixel_off_still_counts() {
        let (w, h) = (40, 30);
        // The marker one pixel up and left of the corner (the window landed
        // a pixel off): the points tested sit well inside each colour.
        let mut px = picture(w, h, (20, 20, 20), Some((w - MARKER - 1, h - MARKER - 1)), 1.0);
        assert!(found(&px, w, h));
        px = picture(w, h, (20, 20, 20), Some((1, 1)), 1.0);
        assert!(found(&px, w, h));
    }

    #[test]
    fn the_pattern_is_the_same_from_every_side() {
        for y in 0..MARKER {
            for x in 0..MARKER {
                let p = marker_rgb(x, y);
                assert_eq!(p, marker_rgb(MARKER - 1 - y, x), "quarter turn at {x},{y}");
                assert_eq!(p, marker_rgb(MARKER - 1 - x, MARKER - 1 - y), "half turn at {x},{y}");
            }
        }
    }

    #[test]
    fn the_verdict_needs_the_marker_or_enough_late_frames() {
        // Seen in any frame: seen.
        assert_eq!(judge(&[(10, false), (30, true)], 31), Some(Seen::Yes { ms: 30, frames: 2 }));
        // Early frames without it say nothing yet (a game leaving
        // independent flip takes a frame or two to be composed).
        assert_eq!(judge(&[(10, false), (30, false), (60, false)], 70), None);
        // Two frames after the grace without it: not seen.
        assert_eq!(judge(&[(10, false), (90, false), (110, false)], 111), Some(Seen::No { ms: 111, frames: 3 }));
        // One late frame only, then the time is up: not seen.
        assert_eq!(judge(&[(120, false)], LIMIT_MS), Some(Seen::No { ms: LIMIT_MS, frames: 1 }));
        // Nothing at all in time (a paused game in exclusive full screen).
        assert_eq!(judge(&[], LIMIT_MS), Some(Seen::NoFrame { ms: LIMIT_MS }));
        assert_eq!(judge(&[], LIMIT_MS - 1), None);
        // Only a seen marker means visible.
        assert!(Seen::Yes { ms: 1, frames: 1 }.visible());
        assert!(!Seen::No { ms: 1, frames: 1 }.visible());
        assert!(!Seen::NoFrame { ms: 1 }.visible());
        assert!(!Seen::Failed("x".into()).visible());
    }

    #[test]
    fn the_marker_sits_in_the_screens_bottom_right_corner() {
        assert_eq!(marker_place((0, 0, 1920, 1080)), (1908, 1068));
        assert_eq!(marker_place((-1280, 0, 0, 1024)), (-12, 1012));
        assert!(corner_boxes(11, 100).is_none());
        assert_eq!(corner_boxes(1920, 1080).unwrap()[3], (1908, 1068));
    }
}
