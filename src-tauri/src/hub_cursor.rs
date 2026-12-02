//! The live hub's own pointer over a game.
//!
//! A game in play hides the system cursor and locks it (ClipCursor to its
//! window or to one point, often SetCursorPos to the centre every frame) and
//! turns its camera from raw input. So the system cursor can never reach the
//! hub, and moving the mouse turns the camera. While the live hub is up over
//! such a game, `hub_input` keeps every move from the game (its low-level
//! hook swallows them, raw input included), moves a pointer of our own by
//! the same amounts, and maps the clicks to it. The real cursor is never
//! moved, shown, hidden or unclipped: when the hub closes the game finds it
//! exactly as it left it.
//!
//! This file draws that pointer: a tiny topmost window of our own (layered,
//! per-pixel alpha, click-through, never activated, kept out of captures)
//! with the system's own cursor shape for what is under it (arrow, hand,
//! I-beam, resize arrows, cross), at the user's cursor size and scheme
//! (`LoadCursorW` gives the shared system cursors as the user set them).

/// A cursor drawn once on black and once on white (BGRA rows, `w` x `h`)
/// as a premultiplied BGRA picture for a layered window. A pixel that came
/// out the same on both is opaque; one that let the background through is
/// (partly) transparent; one that inverted it (the classic I-beam) is drawn
/// white, with a dark ring around those pixels so it shows on any game.
pub(crate) fn compose(black: &[u8], white: &[u8], w: usize, h: usize) -> Vec<u8> {
    let n = w * h;
    let mut out = vec![0u8; n * 4];
    let mut inverted = vec![false; n];
    for i in 0..n.min(black.len() / 4).min(white.len() / 4) {
        let b = &black[i * 4..i * 4 + 3];
        let wh = &white[i * 4..i * 4 + 3];
        if (0..3).any(|c| (wh[c] as i32) < (b[c] as i32)) {
            inverted[i] = true;
            out[i * 4..i * 4 + 4].copy_from_slice(&[255, 255, 255, 255]);
            continue;
        }
        let through = (0..3).map(|c| wh[c] as i32 - b[c] as i32).max().unwrap_or(0);
        let a = (255 - through).clamp(0, 255) as u8;
        // On black the colour is already premultiplied (colour x alpha).
        out[i * 4] = b[0].min(a);
        out[i * 4 + 1] = b[1].min(a);
        out[i * 4 + 2] = b[2].min(a);
        out[i * 4 + 3] = a;
    }
    // The ring: an empty pixel next to an inverted one goes dark.
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if inverted[i] || out[i * 4 + 3] != 0 {
                continue;
            }
            let near = (x > 0 && inverted[i - 1]) || (x + 1 < w && inverted[i + 1]) || (y > 0 && inverted[i - w]) || (y + 1 < h && inverted[i + w]);
            if near {
                out[i * 4..i * 4 + 4].copy_from_slice(&[0, 0, 0, 200]);
            }
        }
    }
    out
}

#[cfg(windows)]
pub(crate) mod imp {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetObjectW, ReleaseDC, SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS, HBITMAP, HDC,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DrawIconEx, GetIconInfo, LoadCursorW, RegisterClassW, SetWindowPos, UpdateLayeredWindow, DI_NORMAL, HCURSOR, HICON,
        HWND_TOPMOST, ICONINFO, IDC_ARROW, IDC_CROSS, IDC_HAND, IDC_IBEAM, IDC_NO, IDC_SIZEALL, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE, IDC_SIZEWE, SWP_ASYNCWINDOWPOS,
        SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, ULW_ALPHA, WM_MOUSEACTIVATE, MA_NOACTIVATE, WNDCLASSW, WS_EX_LAYERED,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    const CLASS: PCWSTR = w!("LastshotHubPointer");

    /// The system cursor for one of the hub's cursor kinds (0 arrow, 1 hand,
    /// 2 I-beam, 3 move, 4 not allowed, 5-8 resize, 9 cross).
    pub fn system_cursor(kind: u32) -> Option<HCURSOR> {
        let id = match kind {
            1 => IDC_HAND,
            2 => IDC_IBEAM,
            3 => IDC_SIZEALL,
            4 => IDC_NO,
            5 => IDC_SIZEWE,
            6 => IDC_SIZENS,
            7 => IDC_SIZENWSE,
            8 => IDC_SIZENESW,
            9 => IDC_CROSS,
            _ => IDC_ARROW,
        };
        unsafe { LoadCursorW(None, id).ok() }
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_MOUSEACTIVATE {
            return LRESULT(MA_NOACTIVATE as isize);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// Makes the pointer's window (hidden) on the calling thread, which
    /// owns it and must destroy it.
    pub unsafe fn make() -> Option<HWND> {
        let module = GetModuleHandleW(None).ok()?;
        static REGISTERED: std::sync::Once = std::sync::Once::new();
        REGISTERED.call_once(|| {
            let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
            RegisterClassW(&class);
        });
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            CLASS,
            w!(""),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            module,
            None,
        )
        .ok()?;
        // Never in a recording or a screenshot (like the hub itself).
        crate::floating::exclude_hwnd(hwnd.0 as isize);
        Some(hwnd)
    }

    /// One 32-bit top-down DIB of `w` x `h`, filled with `fill` (BGRA).
    unsafe fn dib(dc: HDC, w: i32, h: i32, fill: u8) -> Option<(HBITMAP, *mut u8)> {
        let bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
        if bits.is_null() {
            let _ = DeleteObject(bmp);
            return None;
        }
        std::ptr::write_bytes(bits as *mut u8, fill, (w * h * 4) as usize);
        Some((bmp, bits as *mut u8))
    }

    /// Draws cursor `kind` into the window with its hot spot at `at`
    /// (screen px) and shows it. Returns the hot spot (window px).
    pub unsafe fn paint(hwnd: HWND, kind: u32, at: (i32, i32)) -> Option<(i32, i32)> {
        let cur = system_cursor(kind)?;
        let mut ii = ICONINFO::default();
        GetIconInfo(HICON(cur.0), &mut ii).ok()?;
        let mut bm = BITMAP::default();
        let src = if !ii.hbmColor.is_invalid() { ii.hbmColor } else { ii.hbmMask };
        let got = GetObjectW(src, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
        let (w, h) = (bm.bmWidth, if ii.hbmColor.is_invalid() { bm.bmHeight / 2 } else { bm.bmHeight });
        let hot = (ii.xHotspot as i32, ii.yHotspot as i32);
        if !ii.hbmColor.is_invalid() {
            let _ = DeleteObject(ii.hbmColor);
        }
        if !ii.hbmMask.is_invalid() {
            let _ = DeleteObject(ii.hbmMask);
        }
        if got == 0 || w <= 0 || h <= 0 || w > 256 || h > 256 {
            return None;
        }
        let screen = GetDC(None);
        if screen.is_invalid() {
            return None;
        }
        let mem = CreateCompatibleDC(screen);
        let mut shown = None;
        if let (Some((b_bmp, b_bits)), Some((w_bmp, w_bits))) = (dib(mem, w, h, 0), dib(mem, w, h, 255)) {
            let n = (w * h * 4) as usize;
            let old = SelectObject(mem, b_bmp);
            let _ = DrawIconEx(mem, 0, 0, HICON(cur.0), w, h, 0, None, DI_NORMAL);
            SelectObject(mem, w_bmp);
            let _ = DrawIconEx(mem, 0, 0, HICON(cur.0), w, h, 0, None, DI_NORMAL);
            let black = std::slice::from_raw_parts(b_bits, n).to_vec();
            let white = std::slice::from_raw_parts(w_bits, n).to_vec();
            let px = super::compose(&black, &white, w as usize, h as usize);
            // The result goes into the black one, which is then the window's picture.
            std::ptr::copy_nonoverlapping(px.as_ptr(), b_bits, n);
            SelectObject(mem, b_bmp);
            let dst = POINT { x: at.0 - hot.0, y: at.1 - hot.1 };
            let size = SIZE { cx: w, cy: h };
            let from = POINT { x: 0, y: 0 };
            let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
            if UpdateLayeredWindow(hwnd, screen, Some(&dst), Some(&size), mem, Some(&from), COLORREF(0), Some(&blend), ULW_ALPHA).is_ok() {
                let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
                shown = Some(hot);
            }
            SelectObject(mem, old);
            let _ = DeleteObject(b_bmp);
            let _ = DeleteObject(w_bmp);
        }
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        shown
    }

    /// Moves the pointer so its hot spot is at `at` (screen px).
    pub unsafe fn place(hwnd: HWND, at: (i32, i32), hot: (i32, i32)) {
        let _ = SetWindowPos(hwnd, None, at.0 - hot.0, at.1 - hot.1, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    /// Back on top of every other topmost window (the hub's layer may have
    /// been raised over it).
    pub unsafe fn raise(hwnd: HWND) {
        let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    /// Hidden from any thread, never waiting on the owner (a stuck input
    /// thread cannot answer).
    pub unsafe fn hide_async(hwnd: HWND) {
        let _ = SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_HIDEWINDOW | SWP_ASYNCWINDOWPOS | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    /// Destroys it (on the thread that made it).
    pub unsafe fn destroy(hwnd: HWND) {
        let _ = DestroyWindow(hwnd);
    }
}

#[cfg(test)]
mod tests {
    use super::compose;

    fn px(v: [u8; 4], n: usize) -> Vec<u8> {
        v.iter().copied().cycle().take(n * 4).collect()
    }

    #[test]
    fn opaque_see_through_and_half_pixels_come_out_right() {
        // 4 pixels: opaque red, nothing, half grey, inverting.
        let black = [0, 0, 200, 0, 0, 0, 0, 0, 64, 64, 64, 0, 255, 255, 255, 0];
        let white = [0, 0, 200, 0, 255, 255, 255, 0, 191, 191, 191, 0, 0, 0, 0, 0];
        let out = compose(&black, &white, 4, 1);
        assert_eq!(&out[0..4], &[0, 0, 200, 255], "opaque");
        assert_eq!(&out[4..8], &[0, 0, 0, 0], "see-through");
        assert_eq!(out[11], 128, "half see-through");
        assert!(out[8] <= out[11], "premultiplied");
        assert_eq!(&out[12..16], &[255, 255, 255, 255], "inverting: white");
    }

    #[test]
    fn an_inverting_pixel_gets_a_dark_ring() {
        // 3x3, the middle one inverts: its 4 neighbours go dark, the corners stay empty.
        let mut black = px([0, 0, 0, 0], 9);
        let mut white = px([255, 255, 255, 0], 9);
        black[16..20].copy_from_slice(&[255, 255, 255, 0]);
        white[16..20].copy_from_slice(&[0, 0, 0, 0]);
        let out = compose(&black, &white, 3, 3);
        assert_eq!(&out[16..20], &[255, 255, 255, 255]);
        for i in [1, 3, 5, 7] {
            assert_eq!(&out[i * 4..i * 4 + 4], &[0, 0, 0, 200], "neighbour {i}");
        }
        for i in [0, 2, 6, 8] {
            assert_eq!(out[i * 4 + 3], 0, "corner {i}");
        }
    }

    #[test]
    fn a_plain_see_through_pixel_stays_empty() {
        let out = compose(&px([0, 0, 0, 0], 9), &px([255, 255, 255, 0], 9), 3, 3);
        assert!(out.iter().all(|&b| b == 0));
    }
}
