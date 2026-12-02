//! The picture editor's memory: a saved picture can be edited again with its
//! objects (arrows, text, blur boxes) still objects.
//!
//! For each saved picture this keeps, in `<app data>\markup\`, the scene (the
//! objects, crop and turn, as JSON) and the original pixels the scene was
//! drawn on. Never inside or next to the picture: a blurred password would
//! travel with the file (or its sidecar) when it is shared. An entry only
//! counts while the picture is unchanged (same size and modified time), so a
//! picture changed in another app never gets old objects drawn over it.
//! The store keeps at most `CAP_BYTES`; the oldest entries go first.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::AppHandle;

const CAP_BYTES: u64 = 512 * 1024 * 1024;
/// A scene is a picture's markup: anything bigger is not one of ours.
const MAX_SCENE: usize = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Entry {
    path: String,
    size: u64,
    modified: u64,
    saved: u64,
    scene: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Stored {
    /// The scene's JSON (the page checks every value).
    pub scene: String,
    /// The original picture the objects were drawn on (a PNG in the store).
    pub base: String,
}

fn store_dir() -> PathBuf {
    crate::paths::app_data_dir().join("markup")
}

/// The entry's file stem for a picture path: case-folded (Windows paths), slashes unified, hashed.
fn key_of(path: &str) -> String {
    let norm = path.replace('/', "\\").to_lowercase();
    let mut h: u64 = 0xcbf29ce484222325;
    for b in norm.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

fn stamp(p: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(p).ok()?;
    let t = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
    Some((m.len(), t))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Removes the oldest entries until the store is under `cap` bytes.
fn prune(root: &Path, cap: u64) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    let mut entries: Vec<(u64, u64, String)> = Vec::new();
    let mut total = 0u64;
    for e in rd.flatten() {
        let p = e.path();
        let len = e.metadata().map(|m| m.len()).unwrap_or(0);
        total += len;
        if p.extension().and_then(|x| x.to_str()) == Some("json") {
            let stem = p.file_stem().and_then(|x| x.to_str()).unwrap_or_default().to_string();
            let saved = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Entry>(&t).ok()).map(|e| e.saved).unwrap_or(0);
            let base = std::fs::metadata(root.join(format!("{stem}.png"))).map(|m| m.len()).unwrap_or(0);
            entries.push((saved, len + base, stem));
        }
    }
    entries.sort();
    for (_, size, stem) in entries {
        if total <= cap {
            break;
        }
        let _ = std::fs::remove_file(root.join(format!("{stem}.json")));
        let _ = std::fs::remove_file(root.join(format!("{stem}.png")));
        total = total.saturating_sub(size);
    }
}

fn put_in(root: &Path, path: &str, scene: &str, base_png: &[u8]) -> Result<(), String> {
    if scene.len() > MAX_SCENE {
        return Err("These marks are too big to keep editable.".into());
    }
    let (size, modified) = stamp(Path::new(path)).ok_or("The saved picture could not be found.")?;
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let key = key_of(path);
    crate::paths::write_atomic(&root.join(format!("{key}.png")), base_png).map_err(|e| e.to_string())?;
    let e = Entry { path: path.to_string(), size, modified, saved: now_ms(), scene: scene.to_string() };
    let text = serde_json::to_string(&e).map_err(|e| e.to_string())?;
    crate::paths::write_atomic(&root.join(format!("{key}.json")), text.as_bytes()).map_err(|e| e.to_string())?;
    prune(root, CAP_BYTES);
    Ok(())
}

fn get_in(root: &Path, path: &str) -> Option<Stored> {
    let key = key_of(path);
    let text = std::fs::read_to_string(root.join(format!("{key}.json"))).ok()?;
    let e: Entry = serde_json::from_str(&text).ok()?;
    if !e.path.eq_ignore_ascii_case(path) {
        return None;
    }
    // Changed since (another app, a re-save elsewhere): the objects no longer belong to it.
    if stamp(Path::new(path)) != Some((e.size, e.modified)) {
        return None;
    }
    let base = root.join(format!("{key}.png"));
    base.is_file().then(|| Stored { scene: e.scene, base: base.to_string_lossy().to_string() })
}

/// Keeps a saved picture's objects so a later edit brings them back. `base`: the original pixels (a PNG data URL).
#[tauri::command]
pub async fn markup_put(path: String, scene: String, base: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let png = crate::frames::decode_png(&base)?;
        put_in(&store_dir(), &path, &scene, &png)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Saves a marked-up picture: over `over` (the user's choice, or our own marked copy), else as a new
/// file `stem.png` (numbered when taken) in `dir` (default: the Screenshots folder). With `scene` and
/// `base`, its objects are kept so a later edit brings them back. Returns where it went.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn markup_save(
    app: AppHandle,
    state: tauri::State<'_, crate::commands::AppState>,
    png: String,
    dir: Option<String>,
    stem: String,
    over: Option<String>,
    scene: Option<String>,
    base: Option<String>,
) -> Result<String, String> {
    let shots = state.settings.read().screenshots_dir();
    let path = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let bytes = crate::snip_name::tag_srgb(crate::frames::decode_png(&png)?);
        let target = match over {
            Some(p) => {
                // Only ever over an existing PNG picture (the original the user chose, or our own copy).
                let p = PathBuf::from(p);
                let png = p.extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("png"));
                if !png || !p.is_file() {
                    return Err("That picture is gone or is not a PNG, so it was not written over. Use Save as.".into());
                }
                p
            }
            None => {
                let d = dir.filter(|d| !d.trim().is_empty()).map(PathBuf::from).unwrap_or(shots);
                std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
                crate::frames::free_png_path(&d, &stem)
            }
        };
        crate::paths::write_atomic(&target, &bytes).map_err(|e| format!("The picture could not be saved: {e}"))?;
        let path = target.to_string_lossy().to_string();
        if let (Some(scene), Some(base)) = (scene, base) {
            // Keeping the objects is a bonus: a failure here never loses the saved picture.
            if let Ok(b) = crate::frames::decode_png(&base) {
                let _ = put_in(&store_dir(), &path, &scene, &b);
            }
        }
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())??;
    crate::frames::allow_file(&app, &path);
    Ok(path)
}

/// The objects kept for a picture, when it has not changed since they were saved.
#[tauri::command]
pub async fn markup_get(app: AppHandle, path: String) -> Option<Stored> {
    let found = tauri::async_runtime::spawn_blocking(move || get_in(&store_dir(), &path)).await.ok()??;
    crate::frames::allow_file(&app, &found.base);
    Some(found)
}

/// Lets go of a picture's kept objects (the user chose to keep it flat).
#[tauri::command]
pub async fn markup_forget(path: String) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let root = store_dir();
        let key = key_of(&path);
        let _ = std::fs::remove_file(root.join(format!("{key}.json")));
        let _ = std::fs::remove_file(root.join(format!("{key}.png")));
    })
    .await;
}

/// The text in a picture (a PNG data URL) or a part of it: Windows' own OCR, words with their boxes.
#[tauri::command]
pub async fn markup_ocr(png: String, region: Option<crate::snip::SnipRegion>, lang: Option<String>) -> Result<crate::ocr::OcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::frames::decode_png(&png)?;
        let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).map_err(|e| format!("That picture could not be read: {e}"))?.to_rgb8();
        let (w, h) = img.dimensions();
        let r = region.unwrap_or(crate::snip::SnipRegion { x: 0, y: 0, w: w as i32, h: h as i32 });
        let a = crate::ocr::Area::clamp(r.x, r.y, r.w, r.h, w, h).ok_or("That area is empty.")?;
        crate::ocr::recognize(img.as_raw(), w, a, lang.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-markup-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn keeps_and_finds_a_scene_until_the_picture_changes() {
        let d = tmp("roundtrip");
        let pic = d.join("Shot (marked).png");
        std::fs::write(&pic, b"png-a").unwrap();
        let store = d.join("store");
        let path = pic.to_string_lossy().to_string();
        put_in(&store, &path, "{\"type\":\"lastshot.markup\"}", b"base").unwrap();
        let got = get_in(&store, &path).expect("found");
        assert_eq!(got.scene, "{\"type\":\"lastshot.markup\"}");
        assert_eq!(std::fs::read(&got.base).unwrap(), b"base");
        // The same path in another case or slash finds it (Windows paths).
        assert!(get_in(&store, &path.to_uppercase()).is_some());
        // Changed by another app: no objects.
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&pic, b"png-b-longer").unwrap();
        assert!(get_in(&store, &path).is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn prune_drops_the_oldest_first() {
        let d = tmp("prune");
        for (k, saved) in [("a", 1u64), ("b", 2), ("c", 3)] {
            let e = Entry { path: k.into(), size: 1, modified: 1, saved, scene: "x".repeat(100) };
            std::fs::write(d.join(format!("{k}.json")), serde_json::to_string(&e).unwrap()).unwrap();
            std::fs::write(d.join(format!("{k}.png")), vec![0u8; 1000]).unwrap();
        }
        // Room for about two entries.
        prune(&d, 2500);
        assert!(!d.join("a.json").exists() && !d.join("a.png").exists());
        assert!(d.join("b.json").exists() && d.join("c.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn keys_ignore_case_and_slashes() {
        assert_eq!(key_of("C:/Pics/A.png"), key_of("c:\\pics\\a.PNG"));
        assert_ne!(key_of("C:\\a.png"), key_of("C:\\b.png"));
    }
}
