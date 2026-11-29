//! Live pop-out of a screen part: a chosen rectangle of the desktop mirrored
//! live into a pop-out frame (kind "live", the same frame pinned pictures use).
//!
//! How it works, and why:
//! - **Windows Graphics Capture of the monitor** (`WindowCapture::for_monitor`,
//!   the code the replay engine already has), not desktop duplication: Desktop
//!   Duplication allows one duplicator per output and the replay owns it. WGC
//!   only delivers a frame when something on screen changed, so a still region
//!   costs nothing.
//! - The part is copied on the GPU (`CopySubresourceRegion` into a staging
//!   texture of the part's size, never the whole monitor), read back once, and
//!   sent to the frame's page as raw bytes (RGBA, a 16-byte header first).
//! - **Zero cost when nobody looks:** a hidden or minimised frame, a frozen
//!   view, or a frame the "show over" rules put away drops the capture session
//!   altogether (no GPU work, no copies); the thread only polls the window
//!   every 200 ms.
//! - **No hall of mirrors:** the frame's window is kept out of captures
//!   (`WDA_EXCLUDEFROMCAPTURE`), so it can sit over the part it mirrors.
//! - **No pile-up:** the page acknowledges each frame it painted; the thread
//!   sends at most two frames ahead, so a slow page never queues pictures.
//! - Never over a full-screen game: that is the frames' own rule (`may_show`);
//!   this module never shows or focuses a window.

use serde::Serialize;

/// Frame rates the frame's menu offers.
pub const FPS_CHOICES: [u32; 5] = [5, 10, 15, 30, 60];
pub const DEFAULT_FPS: u32 = 30;
/// A packet starts with this (little endian "LVW1").
pub const MAGIC: u32 = 0x3157_564C;
pub const HEADER: usize = 16;
/// Frames sent but not yet acknowledged by the page.
pub const MAX_AHEAD: u32 = 2;
/// No packet is larger than this many pixels (32 MB of RGBA), whatever the part.
pub const MAX_PACKET_PX: u64 = 8_294_400;
/// A part smaller than this is not worth a frame.
pub const MIN_SIDE: u32 = 8;
/// Larger than this (pixels per side) is clipped: the page paints it all.
pub const MAX_SIDE: u32 = 4096;

pub fn clamp_fps(f: u32) -> u32 {
    f.clamp(1, 60)
}

/// The shortest time between two frames at `fps`.
pub fn interval_ms(fps: u32) -> u64 {
    (1000 / clamp_fps(fps) as u64).max(1)
}

/// A rectangle in desktop pixels.
pub type Rect = (i32, i32, u32, u32);

/// The monitor a part belongs to: the one holding most of it.
pub fn monitor_of(region: Rect, monitors: &[(i32, i32, i32, i32)]) -> Option<usize> {
    let (x, y, w, h) = region;
    let (r, b) = (x as i64 + w as i64, y as i64 + h as i64);
    let mut best: Option<(usize, i64)> = None;
    for (i, &(l, t, mr, mb)) in monitors.iter().enumerate() {
        let iw = (r.min(mr as i64) - (x as i64).max(l as i64)).max(0);
        let ih = (b.min(mb as i64) - (y as i64).max(t as i64)).max(0);
        let a = iw * ih;
        if a > 0 && best.map_or(true, |(_, ba)| a > ba) {
            best = Some((i, a));
        }
    }
    best.map(|(i, _)| i)
}

/// The part in the monitor's own pixels, cut to the monitor and to
/// `MAX_SIDE`; None when too little of it is left on that monitor.
pub fn clip_to_monitor(region: Rect, mon: (i32, i32, i32, i32)) -> Option<(u32, u32, u32, u32)> {
    let (x, y, w, h) = region;
    let l = (x.max(mon.0) - mon.0) as i64;
    let t = (y.max(mon.1) - mon.1) as i64;
    let r = ((x as i64 + w as i64).min(mon.2 as i64) - mon.0 as i64).min(l + MAX_SIDE as i64);
    let b = ((y as i64 + h as i64).min(mon.3 as i64) - mon.1 as i64).min(t + MAX_SIDE as i64);
    let (cw, ch) = (r - l, b - t);
    if cw < MIN_SIDE as i64 || ch < MIN_SIDE as i64 {
        return None;
    }
    Some((l as u32, t as u32, cw as u32, ch as u32))
}

pub fn header(w: u32, h: u32, seq: u32) -> [u8; HEADER] {
    let mut o = [0u8; HEADER];
    o[0..4].copy_from_slice(&MAGIC.to_le_bytes());
    o[4..8].copy_from_slice(&w.to_le_bytes());
    o[8..12].copy_from_slice(&h.to_le_bytes());
    o[12..16].copy_from_slice(&seq.to_le_bytes());
    o
}

pub fn parse_header(b: &[u8]) -> Option<(u32, u32, u32)> {
    if b.len() < HEADER {
        return None;
    }
    let n = |i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    if n(0) != MAGIC {
        return None;
    }
    let (w, h) = (n(4), n(8));
    if (b.len() - HEADER) as u64 != w as u64 * h as u64 * 4 {
        return None;
    }
    Some((w, h, n(12)))
}

/// Appends the rows of a BGRA picture (rows `pitch` bytes apart) to `out` as
/// opaque RGBA (a canvas's `ImageData` order).
pub fn append_rgba(src: &[u8], pitch: usize, w: usize, h: usize, out: &mut Vec<u8>) {
    out.reserve(w * h * 4);
    for y in 0..h {
        let row = &src[y * pitch..y * pitch + w * 4];
        let at = out.len();
        out.extend_from_slice(row);
        for px in out[at..].chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
    }
}

/// Whether the thread may send another frame.
pub fn may_send(sent: u32, acked: u32) -> bool {
    sent.wrapping_sub(acked) < MAX_AHEAD
}

/// Mip level to read back: the largest k whose size still covers the display
/// (never smaller than what is shown), and small enough for `MAX_PACKET_PX`.
pub fn mip_level(cw: u32, ch: u32, dw: u32, dh: u32) -> u32 {
    let mut k = 0u32;
    while k < 6 {
        let (nw, nh) = (cw >> (k + 1), ch >> (k + 1));
        if dw > 0 && dh > 0 && nw >= 1 && nh >= 1 && nw >= dw && nh >= dh {
            k += 1;
        } else {
            break;
        }
    }
    // The cap on its own, when no display size is known (or it is huge).
    while k < 6 && ((cw >> k).max(1) as u64 * (ch >> k).max(1) as u64) > MAX_PACKET_PX {
        k += 1;
    }
    k
}

/// The size of mip level `k`.
pub fn mip_size(cw: u32, ch: u32, k: u32) -> (u32, u32) {
    ((cw >> k).max(1), (ch >> k).max(1))
}

/// Where the frame's own window falls in the picture sent (packet pixels), if
/// it overlaps the part. `frame` is the window in desktop pixels (l, t, r, b),
/// `mon` the monitor, `clip` the part in the monitor's pixels, `k` the mip level.
pub fn self_rect(frame: (i32, i32, i32, i32), mon: (i32, i32, i32, i32), clip: (u32, u32, u32, u32), k: u32) -> Option<(u32, u32, u32, u32)> {
    let (cx, cy, cw, ch) = clip;
    let l = (frame.0 - mon.0).max(cx as i32).min((cx + cw) as i32);
    let t = (frame.1 - mon.1).max(cy as i32).min((cy + ch) as i32);
    let r = (frame.2 - mon.0).max(cx as i32).min((cx + cw) as i32);
    let b = (frame.3 - mon.1).max(cy as i32).min((cy + ch) as i32);
    if r <= l || b <= t {
        return None;
    }
    let (x0, y0) = (((l - cx as i32) as u32) >> k, ((t - cy as i32) as u32) >> k);
    let (x1, y1) = ((((r - cx as i32) as u32) + (1 << k) - 1) >> k, (((b - cy as i32) as u32) + (1 << k) - 1) >> k);
    Some((x0, y0, x1 - x0, y1 - y0))
}

/// Makes a rectangle of an RGBA picture see-through (the frame's own window,
/// so the mirror never shows itself).
pub fn blank_rect(rgba: &mut [u8], w: u32, h: u32, (x, y, rw, rh): (u32, u32, u32, u32)) {
    for row in y..(y + rh).min(h) {
        let a = (row as usize * w as usize + x as usize) * 4;
        let z = (row as usize * w as usize + (x + rw).min(w) as usize) * 4;
        if a < z && z <= rgba.len() {
            rgba[a..z].fill(0);
        }
    }
}

/// Whether an ack may move the counter: only up to what was sent.
pub fn ack_ok(sent: u32, acked: u32, seq: u32) -> bool {
    seq.wrapping_sub(acked) <= sent.wrapping_sub(acked)
}

/// What a running view reports when it starts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveInfo {
    pub w: u32,
    pub h: u32,
    pub fps: u32,
    /// Tags every `live_ack` (an ack of an older session is ignored).
    pub session: u32,
    /// Something the user should know ("this Windows cannot hide the frame from captures").
    pub warn: Option<String>,
}

/// Checks a part before a capture starts.
pub fn check_region((_, _, w, h): Rect) -> Result<(), String> {
    if w < MIN_SIDE || h < MIN_SIDE {
        return Err("That part of the screen is too small to mirror.".into());
    }
    Ok(())
}

/// The frame that is waiting for a new part to be picked (see `live_repick`).
static REPICK: parking_lot::Mutex<Option<String>> = parking_lot::Mutex::new(None);

#[cfg(windows)]
pub use imp::*;

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::media::wincap::WindowCapture;
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, OnceLock};
    use std::time::{Duration, Instant};
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::{AppHandle, Emitter, Manager};
    use windows::Win32::Foundation::{HMODULE, HWND, POINT, RECT};
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11ShaderResourceView, ID3D11Texture2D, D3D11_BIND_RENDER_TARGET,
        D3D11_BIND_SHADER_RESOURCE, D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
        D3D11_RESOURCE_MISC_GENERATE_MIPS, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, MonitorFromPoint, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE};

    static SESSION_SEQ: AtomicU32 = AtomicU32::new(0);

    struct Shared {
        session: u32,
        hwnd: isize,
        stop: AtomicBool,
        paused: AtomicBool,
        fps: AtomicU32,
        sent: AtomicU32,
        acked: AtomicU32,
        region: Mutex<Rect>,
        gen: AtomicU32,
        show_rec: AtomicBool,
        /// The frame window really is kept out of captures.
        excluded: AtomicBool,
        disp_w: AtomicU32,
        disp_h: AtomicU32,
    }

    fn sessions() -> &'static Mutex<HashMap<String, Arc<Shared>>> {
        static S: OnceLock<Mutex<HashMap<String, Arc<Shared>>>> = OnceLock::new();
        S.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Test copies never look at the screen (they run on the user's PC); the
    /// sandbox sets `LASTSHOT_LIVE_OK=1` to try it for real.
    fn refused() -> bool {
        std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") && std::env::var("LASTSHOT_LIVE_OK").as_deref() != Ok("1")
    }

    type Mon = (isize, (i32, i32, i32, i32));

    fn monitors() -> Vec<Mon> {
        unsafe extern "system" fn cb(m: HMONITOR, _: HDC, _: *mut RECT, lp: windows::Win32::Foundation::LPARAM) -> windows::Win32::Foundation::BOOL {
            let out = &mut *(lp.0 as *mut Vec<Mon>);
            let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(m, &mut mi).as_bool() {
                let r = mi.rcMonitor;
                out.push((m.0 as isize, (r.left, r.top, r.right, r.bottom)));
            }
            true.into()
        }
        let mut v: Vec<Mon> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(cb), windows::Win32::Foundation::LPARAM(&mut v as *mut _ as isize));
        }
        if v.is_empty() {
            unsafe {
                let m = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTONEAREST);
                let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
                if GetMonitorInfoW(m, &mut mi).as_bool() {
                    let r = mi.rcMonitor;
                    v.push((m.0 as isize, (r.left, r.top, r.right, r.bottom)));
                }
            }
        }
        v
    }

    fn device() -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        let mut dev: Option<ID3D11Device> = None;
        let mut ctx: Option<ID3D11DeviceContext> = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            )
            .map_err(|e| format!("No graphics device for the live view: {}", e.message()))?;
        }
        Ok((dev.ok_or("No graphics device")?, ctx.ok_or("No graphics context")?))
    }

    /// The device on the graphics card that drives `mon` (a hybrid laptop has two cards); the
    /// default adapter when it cannot be found.
    fn device_for(mon: (i32, i32, i32, i32)) -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
        unsafe {
            if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
                let mut i = 0;
                while let Ok(adapter) = factory.EnumAdapters1(i) {
                    i += 1;
                    let mut j = 0;
                    while let Ok(output) = adapter.EnumOutputs(j) {
                        j += 1;
                        let Ok(d) = output.GetDesc() else { continue };
                        let c = d.DesktopCoordinates;
                        if (c.left, c.top, c.right, c.bottom) != mon {
                            continue;
                        }
                        let mut dev: Option<ID3D11Device> = None;
                        let mut ctx: Option<ID3D11DeviceContext> = None;
                        if D3D11CreateDevice(&adapter, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, Some(&[D3D_FEATURE_LEVEL_11_0]), D3D11_SDK_VERSION, Some(&mut dev), None, Some(&mut ctx)).is_ok() {
                            if let (Some(d), Some(c)) = (dev, ctx) {
                                return Ok((d, c));
                            }
                        }
                    }
                }
            }
        }
        device()
    }

    fn desc(w: u32, h: u32, mips: u32) -> D3D11_TEXTURE2D_DESC {
        D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: mips,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        }
    }

    fn texture(dev: &ID3D11Device, d: &D3D11_TEXTURE2D_DESC) -> Result<ID3D11Texture2D, String> {
        let mut t: Option<ID3D11Texture2D> = None;
        unsafe { dev.CreateTexture2D(d, None, Some(&mut t)) }.map_err(|e| e.message().to_string())?;
        t.ok_or_else(|| "No texture".to_string())
    }

    /// Everything that depends on the part, the monitor and the display size.
    struct Plan {
        hmon: isize,
        mon: (i32, i32, i32, i32),
        clip: (u32, u32, u32, u32),
        k: u32,
        out: (u32, u32),
        stage: ID3D11Texture2D,
        mip: Option<(ID3D11Texture2D, ID3D11ShaderResourceView)>,
    }

    type Geo = (isize, (i32, i32, i32, i32), (u32, u32, u32, u32), u32);

    /// Where the part is now: the monitor, the clip and the mip level.
    fn geometry(region: Rect, disp: (u32, u32)) -> Result<Geo, String> {
        check_region(region)?;
        let mons = monitors();
        let rects: Vec<_> = mons.iter().map(|m| m.1).collect();
        let at = monitor_of(region, &rects).ok_or("That part of the screen is not on any monitor.")?;
        let (hmon, mon) = mons[at];
        let clip = clip_to_monitor(region, mon).ok_or("That part of the screen is too small or off the monitor.")?;
        let k = mip_level(clip.2, clip.3, disp.0, disp.1);
        Ok((hmon, mon, clip, k))
    }

    fn make_plan(dev: &ID3D11Device, region: Rect, disp: (u32, u32)) -> Result<Plan, String> {
        let (hmon, mon, clip, k) = geometry(region, disp)?;
        let out = mip_size(clip.2, clip.3, k);
        let mut sd = desc(out.0, out.1, 1);
        sd.Usage = D3D11_USAGE_STAGING;
        sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        let stage = texture(dev, &sd)?;
        let mip = if k > 0 {
            let mut md = desc(clip.2, clip.3, k + 1);
            md.BindFlags = (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32;
            md.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS.0 as u32;
            let t = texture(dev, &md)?;
            let mut srv: Option<ID3D11ShaderResourceView> = None;
            unsafe { dev.CreateShaderResourceView(&t, None, Some(&mut srv)) }.map_err(|e| e.message().to_string())?;
            Some((t, srv.ok_or("No view")?))
        } else {
            None
        };
        Ok(Plan { hmon, mon, clip, k, out, stage, mip })
    }

    fn apply_affinity(hwnd: isize, show_rec: bool) -> bool {
        unsafe { SetWindowDisplayAffinity(HWND(hwnd as _), if show_rec { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE }).is_ok() }
    }

    fn note(chan: &Channel<InvokeResponseBody>, kind: &str, text: &str) {
        let _ = chan.send(InvokeResponseBody::Json(serde_json::json!({ "kind": kind, "text": text }).to_string()));
    }

    /// Starts (or restarts) the live view of frame `id` for `region` (desktop pixels).
    pub fn start(app: &AppHandle, id: &str, region: Rect, fps: u32, show_rec: bool, disp: (u32, u32), chan: Channel<InvokeResponseBody>) -> Result<LiveInfo, String> {
        if refused() {
            return Err("Live view is off in test copies (it would look at the real screen).".into());
        }
        stop(id);
        let (_, _, (_, _, cw, ch), k) = geometry(region, disp)?;
        let (ow, oh) = mip_size(cw, ch, k);
        let label = crate::frames::label_of(id);
        let win = app.get_webview_window(&label).ok_or("That frame is closed")?;
        let hwnd = win.hwnd().map_err(|e| e.to_string())?.0 as isize;
        // The frame never shows in its own capture (nor in the replay), unless the user asked for it.
        let applied = apply_affinity(hwnd, show_rec);
        let warn = (!show_rec && !applied).then(|| "This version of Windows cannot keep the frame out of screen captures: the part under the frame is left blank where it overlaps.".to_string());
        let fps = clamp_fps(fps);
        let sh = Arc::new(Shared {
            session: SESSION_SEQ.fetch_add(1, Ordering::Relaxed) + 1,
            hwnd,
            stop: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            fps: AtomicU32::new(fps),
            sent: AtomicU32::new(0),
            acked: AtomicU32::new(0),
            region: Mutex::new(region),
            gen: AtomicU32::new(0),
            show_rec: AtomicBool::new(show_rec),
            excluded: AtomicBool::new(!show_rec && applied),
            disp_w: AtomicU32::new(disp.0),
            disp_h: AtomicU32::new(disp.1),
        });
        sessions().lock().insert(id.to_string(), sh.clone());
        let (app2, id2) = (app.clone(), id.to_string());
        let info = LiveInfo { w: ow, h: oh, fps, session: sh.session, warn };
        std::thread::Builder::new()
            .name("live-view".into())
            .spawn(move || {
                // Below normal: the user's apps always win.
                unsafe {
                    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
                    let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
                }
                run(&app2, &id2, &sh, chan);
                let mut s = sessions().lock();
                // Only forget our own entry (a restart may have replaced it).
                if s.get(&id2).map_or(false, |e| Arc::ptr_eq(e, &sh)) {
                    s.remove(&id2);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(info)
    }

    /// Ends the session with a visible message (the page shows it with a way out).
    fn fail(chan: &Channel<InvokeResponseBody>, text: &str) {
        log::warn!("[live] {text}");
        note(chan, "error", text);
    }

    fn run(app: &AppHandle, id: &str, sh: &Arc<Shared>, chan: Channel<InvokeResponseBody>) {
        let first = geometry(*sh.region.lock(), (sh.disp_w.load(Ordering::Acquire), sh.disp_h.load(Ordering::Acquire))).ok().map(|g| g.1);
        let mut dev_mon = first.unwrap_or((0, 0, 0, 0));
        let (mut dev, mut ctx) = match first.map_or_else(device, device_for) {
            Ok(d) => d,
            Err(e) => return fail(&chan, &e),
        };
        let hwnd = HWND(sh.hwnd as _);
        let mut plan: Option<Plan> = None;
        let mut cap: Option<WindowCapture> = None;
        let mut seen_gen = u32::MAX;
        let mut seen_disp = (0u32, 0u32);
        let mut topo_at = Instant::now();
        let mut have = false;
        let mut out: Vec<u8> = Vec::new();
        let mut cap_fails = 0u32;
        let mut retry_at = Instant::now();
        let mut gone_since: Option<Instant> = None;
        loop {
            if sh.stop.load(Ordering::Acquire) || app.get_webview_window(&crate::frames::label_of(id)).is_none() {
                break;
            }
            let region = *sh.region.lock();
            let disp = (sh.disp_w.load(Ordering::Acquire), sh.disp_h.load(Ordering::Acquire));
            let seen = unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() };
            // A game in front always wins; a frozen, hidden or minimised frame costs nothing.
            if !seen || sh.paused.load(Ordering::Acquire) || crate::frames::game_in_front() {
                cap = None;
                have = false;
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
            // The part, the monitor or the display size changed (or a second passed: a monitor
            // may have been unplugged or its resolution changed).
            let g = sh.gen.load(Ordering::Acquire);
            let recheck = topo_at.elapsed() >= Duration::from_millis(1000);
            if plan.is_none() || g != seen_gen || disp != seen_disp || recheck {
                topo_at = Instant::now();
                match geometry(region, disp) {
                    Ok((hmon, mon, clip, k)) => {
                        gone_since = None;
                        // The card that drives this monitor makes the device (a hybrid laptop has two).
                        if dev_mon != mon {
                            match device_for(mon) {
                                Ok((d, c)) => {
                                    dev = d;
                                    ctx = c;
                                    dev_mon = mon;
                                    plan = None;
                                    cap = None;
                                }
                                Err(e) => return fail(&chan, &e),
                            }
                        }
                        let same = plan.as_ref().is_some_and(|p| p.hmon == hmon && p.mon == mon && p.clip == clip && p.k == k);
                        if !same {
                            match make_plan(&dev, region, disp) {
                                Ok(p) => {
                                    if plan.as_ref().map_or(true, |o| o.hmon != p.hmon || o.mon != p.mon) {
                                        cap = None;
                                    }
                                    plan = Some(p);
                                    have = false;
                                }
                                Err(e) => return fail(&chan, &format!("The live view stopped: {e}")),
                            }
                        }
                        seen_gen = g;
                        seen_disp = disp;
                    }
                    Err(e) => {
                        // The screen is gone (unplugged) or the part left every screen.
                        cap = None;
                        have = false;
                        let t = *gone_since.get_or_insert_with(Instant::now);
                        if t.elapsed() > Duration::from_secs(15) {
                            return fail(&chan, &format!("The screen this part was on is gone ({e}) Pick the part again."));
                        }
                        std::thread::sleep(Duration::from_millis(500));
                        continue;
                    }
                }
            }
            let Some(p) = plan.as_ref() else { continue };
            if cap.is_none() {
                if Instant::now() < retry_at {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                match WindowCapture::for_monitor(&dev, HMONITOR(p.hmon as _), false) {
                    Ok(c) => {
                        cap = Some(c);
                        cap_fails = 0;
                    }
                    Err(e) => {
                        cap_fails += 1;
                        log::warn!("[live] could not start the capture: {e}");
                        if cap_fails >= 4 {
                            return fail(&chan, &format!("The live view could not start the screen capture: {e}"));
                        }
                        retry_at = Instant::now() + Duration::from_secs(2);
                        continue;
                    }
                }
            }
            let t0 = Instant::now();
            let (cx, cy, cw, ch) = p.clip;
            let mut stale = false;
            if let Some(c) = cap.as_mut() {
                if c.is_closed() {
                    cap = None;
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                // Always drain, and keep the newest picture in the staging texture.
                let new = c.with_latest(|tex| {
                    let mut td = D3D11_TEXTURE2D_DESC::default();
                    unsafe { tex.GetDesc(&mut td) };
                    if td.Width < cx + cw || td.Height < cy + ch {
                        return None; // the monitor changed size under us
                    }
                    let b = D3D11_BOX { left: cx, top: cy, front: 0, right: cx + cw, bottom: cy + ch, back: 1 };
                    unsafe {
                        match &p.mip {
                            Some((mt, srv)) => {
                                ctx.CopySubresourceRegion(mt, 0, 0, 0, 0, tex, 0, Some(&b));
                                ctx.GenerateMips(srv);
                                ctx.CopySubresourceRegion(&p.stage, 0, 0, 0, 0, mt, p.k, None);
                            }
                            None => ctx.CopySubresourceRegion(&p.stage, 0, 0, 0, 0, tex, 0, Some(&b)),
                        }
                    }
                    Some(())
                });
                match new {
                    Some(Some(())) => have = true,
                    Some(None) => stale = true,
                    None => {}
                }
            }
            if stale {
                topo_at = Instant::now() - Duration::from_secs(2); // look at the monitors at once
                plan = None;
                cap = None;
                continue;
            }
            let sent = sh.sent.load(Ordering::Acquire);
            if have && may_send(sent, sh.acked.load(Ordering::Acquire)) {
                let (ow, oh) = p.out;
                let mut m = D3D11_MAPPED_SUBRESOURCE::default();
                match unsafe { ctx.Map(&p.stage, 0, D3D11_MAP_READ, 0, Some(&mut m)) } {
                    Ok(()) => {
                        let src = unsafe { std::slice::from_raw_parts(m.pData as *const u8, m.RowPitch as usize * oh as usize) };
                        out.clear();
                        out.extend_from_slice(&header(ow, oh, sent.wrapping_add(1)));
                        append_rgba(src, m.RowPitch as usize, ow as usize, oh as usize, &mut out);
                        unsafe { ctx.Unmap(&p.stage, 0) };
                        // Never the frame's own picture inside itself.
                        if sh.show_rec.load(Ordering::Acquire) || !sh.excluded.load(Ordering::Acquire) {
                            let mut r = RECT::default();
                            if unsafe { GetWindowRect(hwnd, &mut r) }.is_ok() {
                                if let Some(sr) = self_rect((r.left, r.top, r.right, r.bottom), p.mon, p.clip, p.k) {
                                    blank_rect(&mut out[HEADER..], ow, oh, sr);
                                }
                            }
                        }
                        have = false;
                        sh.sent.store(sent.wrapping_add(1), Ordering::Release);
                        // A new Vec each time: the channel owns the bytes it sends (same capacity, no regrowth).
                        let cap_hint = out.capacity();
                        let bytes = std::mem::replace(&mut out, Vec::with_capacity(cap_hint));
                        if chan.send(InvokeResponseBody::Raw(bytes)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let lost = unsafe { dev.GetDeviceRemovedReason() }.is_err();
                        return fail(
                            &chan,
                            &if lost {
                                "The graphics card was reset: the live view stopped. Open it again.".to_string()
                            } else {
                                format!("The live view could not read the screen: {}", e.message())
                            },
                        );
                    }
                }
            }
            let want = Duration::from_millis(interval_ms(sh.fps.load(Ordering::Acquire)));
            std::thread::sleep(want.saturating_sub(t0.elapsed()).max(Duration::from_millis(1)));
        }
    }

    pub fn stop(id: &str) {
        if let Some(s) = sessions().lock().remove(id) {
            s.stop.store(true, Ordering::Release);
        }
    }

    pub fn pause(id: &str, on: bool) {
        if let Some(s) = sessions().lock().get(id) {
            if !on {
                // Resuming: whatever was in flight is forgotten (the page drops frames while frozen).
                s.acked.store(s.sent.load(Ordering::Acquire), Ordering::Release);
            }
            s.paused.store(on, Ordering::Release);
        }
    }

    pub fn set_fps(id: &str, fps: u32) {
        if let Some(s) = sessions().lock().get(id) {
            s.fps.store(clamp_fps(fps), Ordering::Release);
        }
    }

    pub fn ack(id: &str, session: u32, seq: u32) {
        if let Some(s) = sessions().lock().get(id) {
            if s.session != session {
                return;
            }
            let (sent, acked) = (s.sent.load(Ordering::Acquire), s.acked.load(Ordering::Acquire));
            if ack_ok(sent, acked, seq) {
                s.acked.store(seq, Ordering::Release);
            }
        }
    }

    pub fn set_display(id: &str, w: u32, h: u32) {
        if let Some(s) = sessions().lock().get(id) {
            s.disp_w.store(w, Ordering::Release);
            s.disp_h.store(h, Ordering::Release);
        }
    }

    /// The part cut to its monitor, in desktop pixels.
    pub fn clipped(region: Rect) -> Result<Rect, String> {
        let (_, mon, (cx, cy, cw, ch), _) = geometry(region, (0, 0))?;
        Ok((mon.0 + cx as i32, mon.1 + cy as i32, cw, ch))
    }

    /// Moves the captured part without closing the frame.
    pub fn set_region(app: &AppHandle, id: &str, region: Rect) -> Result<(), String> {
        check_region(region)?;
        let s = sessions().lock().get(id).cloned().ok_or("The live view is not running.")?;
        *s.region.lock() = region;
        s.gen.fetch_add(1, Ordering::AcqRel);
        let _ = app.emit_to(crate::frames::label_of(id), "lastshot://live-region", serde_json::json!({ "x": region.0, "y": region.1, "w": region.2, "h": region.3 }));
        Ok(())
    }

    /// "Show in recordings": the frame is in screen captures (and the mirror leaves its own spot blank) or not.
    pub fn set_show_rec(id: &str, on: bool) -> bool {
        let Some(s) = sessions().lock().get(id).cloned() else { return false };
        s.show_rec.store(on, Ordering::Release);
        let ok = apply_affinity(s.hwnd, on);
        s.excluded.store(!on && ok, Ordering::Release);
        ok
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[cfg(windows)]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn live_start(
    app: tauri::AppHandle,
    id: String,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    fps: Option<u32>,
    show_in_recordings: Option<bool>,
    display_w: Option<u32>,
    display_h: Option<u32>,
    on_frame: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<LiveInfo, String> {
    check_region((x, y, w, h))?;
    start(&app, &id, (x, y, w, h), fps.unwrap_or(DEFAULT_FPS), show_in_recordings.unwrap_or(false), (display_w.unwrap_or(0), display_h.unwrap_or(0)), on_frame)
}

#[cfg(not(windows))]
#[tauri::command]
pub fn live_start(_id: String) -> Result<LiveInfo, String> {
    Err("Live view needs Windows.".into())
}

#[tauri::command]
pub fn live_stop(id: String) {
    #[cfg(windows)]
    stop(&id);
    #[cfg(not(windows))]
    let _ = id;
}

/// Freezes (`on`) or resumes the capture; a frozen view costs nothing.
#[tauri::command]
pub fn live_pause(id: String, on: bool) {
    #[cfg(windows)]
    pause(&id, on);
    #[cfg(not(windows))]
    let _ = (id, on);
}

#[tauri::command]
pub fn live_fps(id: String, fps: u32) {
    #[cfg(windows)]
    set_fps(&id, fps);
    #[cfg(not(windows))]
    let _ = (id, fps);
}

/// The page painted frame `seq` of `session`.
#[tauri::command]
pub fn live_ack(id: String, session: u32, seq: u32) {
    #[cfg(windows)]
    ack(&id, session, seq);
    #[cfg(not(windows))]
    let _ = (id, session, seq);
}

/// How many device pixels the part covers on screen now (the packet is scaled down to about that).
#[tauri::command]
pub fn live_display(id: String, w: u32, h: u32) {
    #[cfg(windows)]
    set_display(&id, w, h);
    #[cfg(not(windows))]
    let _ = (id, w, h);
}

/// Moves the captured part (desktop pixels) without closing the frame.
#[tauri::command]
pub fn live_set_region(app: tauri::AppHandle, id: String, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    #[cfg(windows)]
    return set_region(&app, &id, (x, y, w, h));
    #[cfg(not(windows))]
    {
        let _ = (app, id, x, y, w, h);
        Err("Live view needs Windows.".into())
    }
}

/// Whether the frame shows in screen captures. Returns false when Windows would not change it.
#[tauri::command]
pub fn live_show_in_recordings(id: String, on: bool) -> bool {
    #[cfg(windows)]
    return set_show_rec(&id, on);
    #[cfg(not(windows))]
    {
        let _ = (id, on);
        false
    }
}

/// The part cut to the monitor it is on (desktop pixels), so a frame opens at the size that will really be mirrored.
#[tauri::command]
pub fn live_clip_region(x: i32, y: i32, w: u32, h: u32) -> Result<(i32, i32, u32, u32), String> {
    check_region((x, y, w, h))?;
    #[cfg(windows)]
    return imp::clipped((x, y, w, h));
    #[cfg(not(windows))]
    Ok((x, y, w, h))
}

/// "Pick the part again" from a frame: opens the snip on Pin live; the part picked there moves this frame's view.
#[tauri::command]
pub fn live_repick(app: tauri::AppHandle, id: String) {
    *REPICK.lock() = Some(id);
    crate::snip::begin_with(app, false, "live");
}

/// The snip was closed without a pick.
pub fn clear_repick() {
    *REPICK.lock() = None;
}

/// Asked by the snip when a Pin live area is picked: the frame to move instead of opening a new one.
#[tauri::command]
pub fn live_take_repick() -> Option<String> {
    REPICK.lock().take()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fps_is_clamped_and_interval_follows() {
        assert_eq!(clamp_fps(0), 1);
        assert_eq!(clamp_fps(500), 60);
        assert_eq!(interval_ms(30), 33);
        assert_eq!(interval_ms(60), 16);
        assert_eq!(interval_ms(0), 1000);
        assert!(FPS_CHOICES.contains(&DEFAULT_FPS));
    }

    #[test]
    fn region_belongs_to_the_monitor_holding_most_of_it() {
        let mons = [(0, 0, 1920, 1080), (1920, 0, 3840, 1080)];
        assert_eq!(monitor_of((100, 100, 400, 300), &mons), Some(0));
        assert_eq!(monitor_of((1800, 100, 400, 300), &mons), Some(1)); // 280 px on the right, 120 on the left
        assert_eq!(monitor_of((5000, 0, 100, 100), &mons), None);
        // A monitor left of the primary (negative coordinates).
        let mons = [(-1920, 0, 0, 1080), (0, 0, 1920, 1080)];
        assert_eq!(monitor_of((-500, 10, 200, 200), &mons), Some(0));
    }

    #[test]
    fn clip_is_monitor_local_and_cut_to_it() {
        let m = (1920, 0, 3840, 1080);
        assert_eq!(clip_to_monitor((2000, 100, 400, 300), m), Some((80, 100, 400, 300)));
        // Partly off the left edge.
        assert_eq!(clip_to_monitor((1900, 100, 400, 300), m), Some((0, 100, 380, 300)));
        // Partly off the bottom.
        assert_eq!(clip_to_monitor((2000, 1000, 400, 300), m), Some((80, 1000, 400, 80)));
        // Nearly nothing left.
        assert_eq!(clip_to_monitor((1915, 0, 12, 100), m), None);
        // Huge parts are limited.
        let big = (0, 0, 8000, 6000);
        let c = clip_to_monitor(big, (0, 0, 8000, 6000)).unwrap();
        assert_eq!((c.2, c.3), (MAX_SIDE, MAX_SIDE));
    }

    #[test]
    fn packet_header_round_trips_and_checks_length() {
        let mut p = header(2, 1, 7).to_vec();
        p.extend_from_slice(&[0; 8]);
        assert_eq!(parse_header(&p), Some((2, 1, 7)));
        p.pop();
        assert_eq!(parse_header(&p), None);
        assert_eq!(parse_header(&[0; 4]), None);
        let mut bad = header(1, 1, 1).to_vec();
        bad.extend_from_slice(&[0; 4]);
        bad[0] = 0;
        assert_eq!(parse_header(&bad), None);
    }

    #[test]
    fn bgra_becomes_opaque_rgba_and_pitch_is_skipped() {
        // Two pixels per row, pitch 12 (4 bytes of padding), two rows.
        let src = [
            1, 2, 3, 0, 4, 5, 6, 0, 99, 99, 99, 99, //
            7, 8, 9, 0, 10, 11, 12, 0, 99, 99, 99, 99,
        ];
        let mut out = Vec::new();
        append_rgba(&src, 12, 2, 2, &mut out);
        assert_eq!(out, vec![3, 2, 1, 255, 6, 5, 4, 255, 9, 8, 7, 255, 12, 11, 10, 255]);
    }

    #[test]
    fn at_most_two_frames_are_ahead_of_the_page() {
        assert!(may_send(0, 0));
        assert!(may_send(1, 0));
        assert!(!may_send(2, 0));
        assert!(may_send(2, 1));
        // The counter wraps.
        assert!(may_send(0, u32::MAX));
        assert!(!may_send(1, u32::MAX));
    }

    #[test]
    fn the_readback_is_scaled_to_the_display_never_below_it() {
        // 1920x1080 shown at 600x340: one halving would give 960x540 (covers), two 480x270 (does not).
        assert_eq!(mip_level(1920, 1080, 600, 340), 1);
        // Shown at full size or larger: no scaling.
        assert_eq!(mip_level(1920, 1080, 1920, 1080), 0);
        assert_eq!(mip_level(1920, 1080, 4000, 3000), 0);
        // No display size known: only the packet cap applies.
        assert_eq!(mip_level(1920, 1080, 0, 0), 0);
        assert!(mip_level(7680, 4320, 0, 0) >= 1);
        assert!(mip_level(4096, 4096, 0, 0) >= 1);
        assert_eq!(mip_size(1920, 1080, 1), (960, 540));
        assert_eq!(mip_size(3, 3, 4), (1, 1));
    }

    #[test]
    fn the_frames_own_spot_is_found_and_blanked() {
        let mon = (1920, 0, 3840, 1080);
        let clip = (100, 100, 400, 300); // desktop 2020..2420 x 100..400
        // Fully inside the part.
        assert_eq!(self_rect((2120, 150, 2220, 250), mon, clip, 0), Some((100, 50, 100, 100)));
        // Sticking out on the left and top: cut to the part.
        assert_eq!(self_rect((1900, 50, 2120, 200), mon, clip, 0), Some((0, 0, 100, 100)));
        // Not touching.
        assert_eq!(self_rect((3000, 150, 3100, 250), mon, clip, 0), None);
        // Scaled by two: rounds outwards so nothing of the frame is left.
        assert_eq!(self_rect((2121, 151, 2221, 251), mon, clip, 1), Some((50, 25, 51, 51)));
        let mut px = vec![9u8; 4 * 4 * 4];
        blank_rect(&mut px, 4, 4, (1, 1, 2, 2));
        assert_eq!(&px[(1 * 4 + 1) * 4..(1 * 4 + 3) * 4], &[0u8; 8]);
        assert_eq!(px[0], 9);
        assert_eq!(px[(1 * 4 + 3) * 4], 9);
        // A rectangle past the edge is cut, never a panic.
        blank_rect(&mut px, 4, 4, (3, 3, 5, 5));
    }

    #[test]
    fn acks_never_run_ahead_of_what_was_sent() {
        assert!(ack_ok(5, 3, 4));
        assert!(ack_ok(5, 3, 5));
        assert!(!ack_ok(5, 3, 6)); // from an older session or made up
        assert!(ack_ok(2, u32::MAX, 0)); // across the wrap
        assert!(!ack_ok(0, 0, 7));
    }

    #[test]
    fn a_part_too_small_says_so() {
        assert!(check_region((0, 0, 4, 100)).unwrap_err().contains("too small"));
        assert!(check_region((0, 0, 0, 0)).unwrap_err().contains("too small"));
        assert!(check_region((0, 0, 100, 100)).is_ok());
    }
}
