//! Tray › Recent: the newest clips, recordings and screenshots, one click to
//! open. Read again when the mouse comes over the tray icon (before its menu
//! can open), so it is current without a timer.

use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use tauri::menu::{MenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};

/// Entries shown.
pub const SHOW: usize = 6;
const VIDEO: [&str; 4] = ["mp4", "mkv", "mov", "webm"];
const PICTURE: [&str; 5] = ["png", "jpg", "jpeg", "webp", "gif"];

static SLOT: Mutex<Option<Submenu<Wry>>> = Mutex::new(None);
static SHOWN: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
/// "Put it back" was offered when the menu was last built.
static PUT_BACK_SHOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn ext_in(p: &Path, list: &[&str]) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| list.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

/// A picture file (by its extension).
pub fn is_picture(p: &Path) -> bool {
    ext_in(p, &PICTURE)
}

fn collect(dir: &Path, depth: u8, out: &mut Vec<(std::time::SystemTime, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else { continue };
        let p = e.path();
        if t.is_dir() {
            if depth > 0 {
                collect(&p, depth - 1, out);
            }
        } else if t.is_file() && (ext_in(&p, &VIDEO) || ext_in(&p, &PICTURE)) {
            if let Ok(m) = e.metadata().and_then(|m| m.modified()) {
                out.push((m, p));
            }
        }
    }
}

/// The newest clips and pictures in `dirs` (and one level of subfolders, the
/// per-game folders), newest first, each file once.
pub fn newest(dirs: &[PathBuf], n: usize) -> Vec<PathBuf> {
    let mut all = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();
    for d in dirs {
        if d.as_os_str().is_empty() || seen.iter().any(|s| s == d) {
            continue;
        }
        seen.push(d.clone());
        collect(d, 1, &mut all);
    }
    all.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out: Vec<PathBuf> = Vec::new();
    for (_, p) in all {
        if !out.contains(&p) {
            out.push(p);
        }
        if out.len() == n {
            break;
        }
    }
    out
}

/// The tray's "Recent" submenu (filled in the background).
pub fn menu(app: &AppHandle) -> tauri::Result<Submenu<Wry>> {
    let none = MenuItem::with_id(app, "recent:none", "Nothing yet", false, None::<&str>)?;
    let sub = Submenu::with_id_and_items(app, "recent", "Recent", true, &[&none])?;
    *SLOT.lock() = Some(sub.clone());
    refresh(app);
    Ok(sub)
}

fn label(p: &Path) -> String {
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // Menus treat & as an accelerator mark.
    let name = name.replace('&', "&&");
    if name.chars().count() > 48 {
        format!("{}…", name.chars().take(47).collect::<String>())
    } else {
        name
    }
}

/// Reads the folders again and rebuilds the submenu when the list changed.
pub fn refresh(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let dirs: Vec<PathBuf> = {
        let s = state.settings.read();
        [&s.output_dir, &s.recording_dir, &s.screenshot_dir].iter().map(|d| PathBuf::from(d.as_str())).collect()
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let list = newest(&dirs, SHOW);
        let put_back = crate::last_saved::deleted();
        let changed = {
            let mut shown = SHOWN.lock();
            let offer_changed = PUT_BACK_SHOWN.swap(put_back.is_some(), Ordering::AcqRel) != put_back.is_some();
            let c = *shown != list || offer_changed;
            if c {
                *shown = list.clone();
            }
            c
        };
        BUSY.store(false, Ordering::Release);
        if !changed {
            return;
        }
        let Some(sub) = SLOT.lock().clone() else { return };
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Ok(items) = sub.items() {
                for it in items {
                    let _ = sub.remove(&it);
                }
            }
            if list.is_empty() {
                if let Ok(i) = MenuItem::with_id(&h, "recent:none", "Nothing yet", false, None::<&str>) {
                    let _ = sub.append(&i);
                }
            }
            for (i, p) in list.iter().enumerate() {
                if let Ok(it) = MenuItem::with_id(&h, format!("recent:{i}"), label(p), true, None::<&str>) {
                    let _ = sub.append(&it);
                }
            }
            // The clip registry's verbs (src/lib/clipActions.ts, "tray"): the same words, for the newest file.
            // One click on a name still opens it; these two act on the first one.
            if !list.is_empty() || put_back.is_some() {
                if let Ok(sep) = tauri::menu::PredefinedMenuItem::separator(&h) {
                    let _ = sub.append(&sep);
                }
                let (open_key, delete_key) = h
                    .try_state::<crate::commands::AppState>()
                    .map(|s| {
                        let s = s.settings.read();
                        (s.hotkey_last_open.clone(), s.hotkey_last_delete.clone())
                    })
                    .unwrap_or_default();
                let with_key = |t: &str, k: &str| if k.trim().is_empty() { t.to_string() } else { format!("{t}	{k}") };
                let mut items: Vec<(&str, String)> = Vec::new();
                if !list.is_empty() {
                    items.push(("recent:open", with_key("Open the newest", &open_key)));
                    items.push(("recent:copy", "Copy the newest".into()));
                    items.push(("recent:folder", "Show the newest in folder".into()));
                    items.push(("recent:delete", with_key("Delete the newest (Recycle Bin)", &delete_key)));
                }
                if let Some(p) = put_back.as_ref() {
                    items.push(("recent:putback", format!("Put back {}", label(p))));
                }
                for (id, text) in items {
                    if let Ok(it) = MenuItem::with_id(&h, id, text, true, None::<&str>) {
                        let _ = sub.append(&it);
                    }
                }
            }
        });
    });
}

/// A click on a Recent entry: a clip opens in Lastshot, a picture in its app.
/// False when `id` is not one of ours.
pub fn on_menu(app: &AppHandle, id: &str) -> bool {
    let Some(rest) = id.strip_prefix("recent:") else { return false };
    if rest == "putback" {
        crate::last_saved::put_back(app);
        return true;
    }
    if rest == "copy" || rest == "folder" || rest == "open" || rest == "delete" {
        let Some(p) = SHOWN.lock().first().cloned() else { return true };
        if !p.is_file() {
            refresh(app);
            return true;
        }
        if rest == "open" {
            crate::open_safe::open_asked(app, crate::open_safe::Open::Saved(p.clone()));
        } else if rest == "delete" {
            crate::last_saved::remember(&p.to_string_lossy());
            crate::last_saved::delete(app);
        } else if rest == "copy" {
            let _ = crate::commands::clipboard::copy_files(&[p]);
        } else {
            crate::open_safe::open_asked(app, crate::open_safe::Open::Reveal(p.clone()));
        }
        return true;
    }
    let Some(p) = rest.parse::<usize>().ok().and_then(|i| SHOWN.lock().get(i).cloned()) else { return true };
    if !p.is_file() {
        refresh(app);
        return true;
    }
    // A click in the tray menu: the user's own ask, opens now.
    crate::open_safe::open_asked(app, crate::open_safe::Open::Saved(p));
    true
}

/// Opens a saved file: a clip in Lastshot, a picture in its app; over a
/// full-screen game, when the game lets go (`open_safe`).
pub fn open_path(app: &AppHandle, p: &Path) {
    crate::open_safe::open(app, crate::open_safe::Open::Saved(p.to_path_buf()));
}

/// A video Lastshot opens itself (the rest opens in its own app).
pub fn is_video(p: &Path) -> bool {
    ext_in(p, &VIDEO)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newest_media_first_with_game_folders_and_no_other_files() {
        let d = std::env::temp_dir().join(format!("lastshot-recent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Valorant").join("deeper")).unwrap();
        let put = |p: PathBuf, secs: u64| {
            std::fs::write(&p, b"x").unwrap();
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + secs)).unwrap();
        };
        put(d.join("old.mp4"), 1);
        put(d.join("Valorant").join("win.mp4"), 3);
        put(d.join("shot.png"), 2);
        put(d.join("notes.txt"), 9);
        put(d.join("Valorant").join("deeper").join("too-deep.mp4"), 8);
        let got = newest(&[d.clone(), d.clone(), PathBuf::new()], 6);
        let names: Vec<String> = got.iter().map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec!["win.mp4", "shot.png", "old.mp4"]);
        assert_eq!(newest(&[d.clone()], 2).len(), 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn labels_keep_ampersands_and_stay_short() {
        assert_eq!(label(Path::new("C:/x/Tom & Jerry.mp4")), "Tom && Jerry.mp4");
        assert!(label(Path::new(&format!("C:/x/{}.mp4", "a".repeat(80)))).chars().count() <= 48);
    }
}
