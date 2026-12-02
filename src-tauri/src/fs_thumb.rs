//! Pictures for any file, like File Explorer's: Windows' own thumbnail of a
//! picture, video, PDF or document (from its thumbnail cache, made by the
//! handlers the PC has installed), or the file's icon when there is none.
//! The Clips explorer's grid uses it for every file outside the clip scan,
//! so a PNG anywhere on the PC shows its picture, not a "PNG" badge.

/// A picture of `path` as a PNG data URL, at most `size` pixels on its long side.
/// `thumb_only`: no icon fallback (None when Windows has no real thumbnail).
#[tauri::command]
pub async fn fs_thumbnail(path: String, size: Option<u32>, thumb_only: Option<bool>) -> Result<Option<String>, String> {
    let size = size.unwrap_or(256).clamp(16, 1024) as i32;
    tauri::async_runtime::spawn_blocking(move || imp::thumbnail(&path, size, thumb_only.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

/// A folder the user opened in the Clips explorer: its files (not its
/// subfolders) may be shown full size in the preview pane and hover-played,
/// like in File Explorer, wherever it is on the PC.
#[tauri::command]
pub fn fs_allow_preview(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    use tauri::Manager;
    let p = std::path::Path::new(&dir);
    if dir.trim().is_empty() || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) || !p.is_dir() {
        return Err(format!("{dir} isn't a folder"));
    }
    app.asset_protocol_scope().allow_directory(p, false).map_err(|e| e.to_string())
}

#[cfg(windows)]
mod imp {
    use base64::Engine;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
    use windows::Win32::UI::Shell::{IShellItem, IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_INCACHEONLY, SIIGBF_RESIZETOFIT, SIIGBF_THUMBNAILONLY};

    /// A file whose data is not on this PC yet (cloud placeholder: recall on open or on data access, or offline).
    pub fn is_placeholder(path: &str) -> bool {
        use std::os::windows::fs::MetadataExt;
        const OFFLINE: u32 = 0x1000;
        const RECALL_ON_OPEN: u32 = 0x40000;
        const RECALL_ON_DATA_ACCESS: u32 = 0x400000;
        std::fs::symlink_metadata(path).map(|m| m.file_attributes() & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0).unwrap_or(false)
    }

    pub fn thumbnail(path: &str, size: i32, thumb_only: bool) -> Result<Option<String>, String> {
        let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let rgba = unsafe {
            // Shell handlers expect a single-threaded apartment; a pool thread
            // keeps it once set (S_FALSE when it already was).
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            let item: IShellItem = match SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None) {
                Ok(i) => i,
                Err(_) => return Ok(None),
            };
            let f: IShellItemImageFactory = item.cast().map_err(|e| e.to_string())?;
            let mut flags = SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK;
            if thumb_only {
                flags |= SIIGBF_THUMBNAILONLY;
            }
            // A OneDrive (or other cloud) placeholder is never downloaded just to draw its thumbnail:
            // only a picture Windows already has is used.
            if is_placeholder(path) {
                flags |= SIIGBF_INCACHEONLY | SIIGBF_THUMBNAILONLY;
            }
            let bmp = match f.GetImage(SIZE { cx: size, cy: size }, flags) {
                Ok(b) => b,
                Err(_) => return Ok(None),
            };
            let out = pixels(bmp);
            let _ = DeleteObject(HGDIOBJ(bmp.0));
            out
        };
        let Some((w, h, mut px)) = rgba else { return Ok(None) };
        straighten(&mut px);
        let img = image::RgbaImage::from_raw(w, h, px).ok_or("bad bitmap")?;
        let mut png = std::io::Cursor::new(Vec::new());
        img.write_to(&mut png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
        Ok(Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png.into_inner()))))
    }

    /// The bitmap's pixels, top-down, as RGBA (alpha still premultiplied).
    unsafe fn pixels(bmp: windows::Win32::Graphics::Gdi::HBITMAP) -> Option<(u32, u32, Vec<u8>)> {
        let mut info = BITMAP::default();
        if GetObjectW(HGDIOBJ(bmp.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut info as *mut _ as *mut _)) == 0 {
            return None;
        }
        let (w, h) = (info.bmWidth, info.bmHeight.abs());
        if w <= 0 || h <= 0 || w > 4096 || h > 4096 {
            return None;
        }
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let dc = CreateCompatibleDC(None);
        let lines = GetDIBits(dc, bmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
        let _ = DeleteDC(dc);
        if lines == 0 {
            return None;
        }
        for p in buf.chunks_exact_mut(4) {
            p.swap(0, 2); // BGRA -> RGBA
        }
        Some((w as u32, h as u32, buf))
    }

    /// Thumbnails come opaque with alpha 0 (photos) or premultiplied (icons).
    fn straighten(px: &mut [u8]) {
        if px.chunks_exact(4).all(|p| p[3] == 0) {
            px.chunks_exact_mut(4).for_each(|p| p[3] = 255);
            return;
        }
        for p in px.chunks_exact_mut(4) {
            let a = p[3] as u32;
            if a > 0 && a < 255 {
                for c in &mut p[..3] {
                    *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn alpha_is_made_straight() {
            let mut photo = vec![10, 20, 30, 0, 40, 50, 60, 0];
            super::straighten(&mut photo);
            assert_eq!(photo, vec![10, 20, 30, 255, 40, 50, 60, 255]);
            let mut icon = vec![64, 0, 0, 128, 0, 0, 0, 0];
            super::straighten(&mut icon);
            assert_eq!(&icon[..4], &[128, 0, 0, 128]);
        }

        #[test]
        fn a_missing_file_has_no_picture() {
            assert_eq!(super::thumbnail(r"C:\no\such\file-lastshot.png", 64, false).unwrap(), None);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn thumbnail(_path: &str, _size: i32, _thumb_only: bool) -> Result<Option<String>, String> {
        Ok(None)
    }
}
