//! The last save, for the in-game keys and the tray: open it, or delete it
//! (Recycle Bin) and put it back, without leaving the game and without a
//! mouse (spec capture-saved-notice A29/A30, B5).
//!
//! - "Open the last clip": a clip opens in Lastshot (the viewer trims it), a
//!   picture in its app. It brings a window to the front: only on the key.
//! - "Delete the last clip": to the Recycle Bin (never for good: a drive
//!   without a bin keeps the file and says so). The same key within 10 s
//!   puts it back. A short low tone says it over a full-screen game, where
//!   no card can show.
//!
//! Keys are registered through the global-shortcut plugin (RegisterHotKey),
//! never an input hook, and are unset until the user picks them.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager};

/// How long a deleted save can be put back with the same key.
pub const UNDO_FOR: Duration = Duration::from_secs(10);

static LAST: Mutex<Option<PathBuf>> = Mutex::new(None);
static DELETED: Mutex<Option<(PathBuf, Instant, Option<crate::save_card::Held>)>> = Mutex::new(None);

/// A notice told about a made file: it is now the last save.
pub fn remember(path: &str) {
    if path.trim().is_empty() {
        return;
    }
    *LAST.lock() = Some(PathBuf::from(path));
}

/// The last save that is still there.
pub fn last() -> Option<PathBuf> {
    LAST.lock().clone().filter(|p| p.is_file())
}

/// The deleted save that "Put it back" (tray) still brings back.
pub fn deleted() -> Option<PathBuf> {
    DELETED.lock().as_ref().map(|(p, _, _)| p.clone())
}

/// A delete that the same key can still undo (within `UNDO_FOR`).
pub fn can_put_back() -> Option<PathBuf> {
    DELETED.lock().as_ref().filter(|(_, at, _)| at.elapsed() < UNDO_FOR).map(|(p, _, _)| p.clone())
}

fn key(app: &AppHandle) -> String {
    app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().hotkey_last_delete.clone()).unwrap_or_default()
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

/// What the delete card says: (title, detail). Pure.
pub fn deleted_words(name: &str, key: &str) -> (String, String) {
    let again = if key.trim().is_empty() { "Tray \u{203a} Recent \u{203a} Put it back".to_string() } else { format!("{key} again puts it back") };
    ("Deleted (Recycle Bin)".into(), format!("{name} \u{b7} {again}"))
}

/// The "Open the last clip" key, the tray item.
pub fn open(app: &AppHandle) {
    match last() {
        Some(p) => crate::tray_recent::open_path(app, &p),
        None => {
            crate::save_card::info(app, "Nothing saved yet", "Save a clip or a screenshot first.");
        }
    }
}

/// The "Delete the last clip" key: deletes it, or (pressed again within
/// 10 s) puts it back.
pub fn delete_or_put_back(app: &AppHandle) {
    if can_put_back().is_some() {
        put_back(app);
    } else {
        delete(app);
    }
}

/// Moves the last save to the Recycle Bin.
pub fn delete(app: &AppHandle) {
    let Some(p) = last() else {
        crate::save_card::info(app, "Nothing to delete", "No save of this session is still there.");
        return;
    };
    let s = p.to_string_lossy().to_string();
    match crate::library_ops::recycle(std::slice::from_ref(&s)) {
        Ok(()) => {
            crate::library_feed::touched(&[s.clone()]);
            let held = crate::save_card::forget_held(&s);
            *DELETED.lock() = Some((p.clone(), Instant::now(), held));
            *LAST.lock() = None;
            if app.try_state::<crate::commands::AppState>().is_some_and(|st| st.settings.read().play_save_sound) {
                crate::save_card::play(crate::save_card::Tone::Removed);
            }
            let (t, d) = deleted_words(&name_of(&p), &key(app));
            // Lastshot's window says it too (its toast when it is in front).
            crate::recording::notice(app, format!("{t}: {d}"), "info");
            crate::save_card::notify(app, crate::save_card::Event::Deleted, crate::save_card::Kind::Info, &t, &d, None, None);
            crate::tray_recent::refresh(app);
            log::info!("[lastshot] the last save went to the Recycle Bin: {}", name_of(&p));
        }
        Err(e) => {
            let why = if e.starts_with(crate::library_ops::NO_BIN_ERR) {
                "Its drive has no Recycle Bin, so it was kept. Delete it in Lastshot to remove it for good.".to_string()
            } else {
                crate::errors::plain(&e).to_string()
            };
            crate::save_card::failed(app, "Not deleted", &why);
        }
    }
}

/// Puts the deleted save back where it was.
pub fn put_back(app: &AppHandle) {
    let Some((p, _, held)) = DELETED.lock().take() else {
        crate::save_card::info(app, "Nothing to put back", "Only the last delete can be put back, for a short while.");
        return;
    };
    match crate::explorer_fs::restore_now(&[p.to_string_lossy().to_string()]) {
        Ok(back) => {
            let at = back.first().map(PathBuf::from).unwrap_or(p);
            remember(&at.to_string_lossy());
            if let Some(h) = held {
                crate::save_card::restore_held(app, h);
            }
            crate::recording::notice(app, format!("Put back: {}", name_of(&at)), "info");
            crate::save_card::notify(app, crate::save_card::Event::Deleted, crate::save_card::Kind::Ok, "Put back", &name_of(&at), None, None);
            crate::tray_recent::refresh(app);
        }
        Err(e) => crate::save_card::failed(app, "Not put back", &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_delete_card_says_how_to_put_it_back() {
        let (t, d) = deleted_words("Valorant 2026.mp4", "Ctrl+Alt+Z");
        assert_eq!(t, "Deleted (Recycle Bin)");
        assert_eq!(d, "Valorant 2026.mp4 \u{b7} Ctrl+Alt+Z again puts it back");
        let (_, d) = deleted_words("a.png", "");
        assert!(d.contains("Put it back"), "no key: the tray way");
    }

    #[test]
    fn only_a_file_that_is_there_is_the_last_save() {
        let f = std::env::temp_dir().join(format!("lastshot-last-{}.mp4", std::process::id()));
        std::fs::write(&f, b"x").unwrap();
        remember(&f.to_string_lossy());
        assert_eq!(last().as_deref(), Some(f.as_path()));
        std::fs::remove_file(&f).unwrap();
        assert!(last().is_none(), "gone from the disk: nothing to open or delete");
        remember("  ");
        assert!(last().is_none());
    }
}
