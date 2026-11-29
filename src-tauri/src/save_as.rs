//! "Save as...": writes a picture (the snip, a pinned picture) to the file the
//! user chose in the Windows save dialog (the dialog itself runs in the page).
//! PNG or JPG only, and the bytes must be what the extension says.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

/// "png" or "jpg" for a path; None for anything else (no other file is written).
pub(crate) fn image_ext(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpg"),
        _ => None,
    }
}

/// Do the bytes look like the kind of picture the extension names?
pub(crate) fn bytes_match(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => bytes.starts_with(&[0x89, b'P', b'N', b'G']),
        "jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        _ => false,
    }
}

/// Writes next to the target first, then replaces it, so a failed write never leaves half a picture
/// over an older file the user chose to overwrite.
fn write_replacing(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut tmp: PathBuf = path.to_path_buf();
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    tmp.set_file_name(format!(".{name}.lastshot-tmp"));
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Save dialogs open in our pages, by window label: the quick bar must not close because a dialog took the focus.
/// The page repeats "open" every 30 s while its dialog is up; a page that died with one open is forgotten
/// after 90 s (and at once when its window is destroyed).
static DIALOGS: parking_lot::Mutex<Vec<(String, std::time::Instant)>> = parking_lot::Mutex::new(Vec::new());
const DIALOG_CAP: std::time::Duration = std::time::Duration::from_secs(90);

pub(crate) fn dialog_open(label: &str) -> bool {
    DIALOGS.lock().iter().any(|(l, t)| l == label && t.elapsed() < DIALOG_CAP)
}

fn set_dialog(label: &str, on: bool) {
    let mut d = DIALOGS.lock();
    d.retain(|(l, t)| l != label && t.elapsed() < DIALOG_CAP);
    if on {
        d.push((label.to_string(), std::time::Instant::now()));
    }
}

/// A window is gone: its dialog flag goes with it.
pub(crate) fn forget_window(label: &str) {
    set_dialog(label, false);
}

#[tauri::command]
pub fn save_dialog_open(window: tauri::Window, on: bool) {
    set_dialog(window.label(), on);
}

/// What the Save as dialog starts with: the same auto name a Save would use (the app's name and the time)
/// and the Screenshots folder (the per-app one when that is set).
#[derive(serde::Serialize)]
pub struct SaveDefault {
    pub stem: String,
    pub dir: String,
}

#[tauri::command]
pub fn save_as_default(state: tauri::State<'_, crate::commands::AppState>) -> SaveDefault {
    let dir = state.settings.read().screenshots_dir();
    let (app_name, folder) = crate::commands::resolve_app_and_folder(&state, None);
    let dir = match folder {
        Some(f) => dir.join(f),
        None => dir,
    };
    SaveDefault { stem: crate::appname::file_stem(&app_name, None, chrono::Local::now()), dir: dir.to_string_lossy().to_string() }
}

/// Saves `data` (a `data:image/...;base64,` URL) to `path`. `png` is used for the clipboard when `copy`.
/// `announce`: tell the app (its "screenshot saved" card) like a normal snip does.
#[tauri::command]
pub async fn save_image_as(app: AppHandle, data: String, path: String, png: Option<String>, copy: bool, announce: bool) -> Result<String, String> {
    use base64::Engine;
    let target = PathBuf::from(&path);
    let ext = image_ext(&target).ok_or_else(|| "Lastshot saves pictures as PNG or JPG. Pick a name ending in .png or .jpg.".to_string())?;
    let decode = |s: &str| -> Result<Vec<u8>, String> {
        let b64 = s.split_once(',').map(|(_, d)| d).unwrap_or(s);
        base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|e| format!("bad image data: {e}"))
    };
    let bytes = decode(&data)?;
    if !bytes_match(ext, &bytes) {
        return Err("The picture is not a ".to_string() + ext.to_ascii_uppercase().as_str() + " (the file name and the picture disagree).");
    }
    let copy_bytes = if copy {
        Some(match png.as_deref() {
            Some(p) => decode(p)?,
            None if ext == "png" => bytes.clone(),
            None => return Err("Nothing to copy.".into()),
        })
    } else {
        None
    };
    let saved = path.clone();
    let (copied, copy_err) = tauri::async_runtime::spawn_blocking(move || -> Result<(bool, Option<String>), String> {
        if let Some(dir) = target.parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
        }
        write_replacing(&target, &bytes)?;
        // Test copies never touch the user's clipboard.
        match copy_bytes {
            // The file is saved by now: a clipboard that is locked is a warning, never a failed save
            // (a Retry would save a second file).
            Some(b) if !crate::startup::test_offscreen() => match crate::snip::copy_png(&b) {
                Ok(()) => Ok((true, None)),
                Err(e) => Ok((false, Some(e))),
            },
            _ => Ok((false, None)),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(e) = copy_err {
        crate::toast::show(&app, "Saved, but not copied", &format!("The picture is saved; the clipboard said: {e}"));
    }
    if announce {
        let _ = app.emit(crate::snip::EVT_SNIP_DONE, crate::snip::SnipDone { path: Some(saved.clone()), copied, ..Default::default() });
    }
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_png_and_jpg_are_written() {
        assert_eq!(image_ext(Path::new("C:/a/b.PNG")), Some("png"));
        assert_eq!(image_ext(Path::new("x.jpeg")), Some("jpg"));
        assert_eq!(image_ext(Path::new("x.jpg")), Some("jpg"));
        assert_eq!(image_ext(Path::new("x.exe")), None);
        assert_eq!(image_ext(Path::new("noext")), None);
    }

    #[test]
    fn a_dialog_flag_is_per_window_and_goes_with_the_window() {
        set_dialog("snip-test", true);
        set_dialog("frame-test", true);
        set_dialog("frame-test", false);
        assert!(dialog_open("snip-test"), "another window's dialog ending leaves it alone");
        assert!(!dialog_open("frame-test"));
        forget_window("snip-test");
        assert!(!dialog_open("snip-test"));
    }

    #[test]
    fn the_bytes_must_match_the_name() {
        assert!(bytes_match("png", &[0x89, b'P', b'N', b'G', 1]));
        assert!(!bytes_match("png", &[0xFF, 0xD8, 0xFF]));
        assert!(bytes_match("jpg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!bytes_match("jpg", b"MZ"));
    }

    #[test]
    fn replacing_overwrites_and_leaves_no_temp_file() {
        let dir = std::env::temp_dir().join(format!("lastshot-saveas-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("shot.png");
        std::fs::write(&p, b"old").unwrap();
        write_replacing(&p, b"new").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
