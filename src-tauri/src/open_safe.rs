//! The one way to open something that can be asked for from inside a game
//! (an in-game key, the tray, a notification's click): a saved file, a
//! folder or Lastshot's window. Nothing ever opens over a full-screen game
//! (a window there would minimise it or take it out of independent flip):
//! the open waits until the game lets go of the screen (another window in
//! front, minimised or closed), the card says "Opens when you leave the
//! game", and it then opens by itself.
//!
//! **What the user asked for with a click opens at once** (user, 2026-12-04:
//! "why if i click tray icon of lastshot it gives notif on 2nd monitor that
//! it will open when game closes???? WHAT IS THAT STUPID THING?"). A click on
//! the tray icon, an item of its menu or a Windows notification's button is
//! the user's own act, made with the mouse outside the game: `open_asked`
//! opens it now. Lastshot's window then goes to a screen no full-screen game
//! holds when there is one; with one screen it opens there anyway (the user
//! asked). Only what can be pressed **inside** a game without leaving it
//! (the in-game keys: open the last save) still waits through `open`.
//!
//! Guard: `no_game_path_opens_anything_directly` (every key, tray and
//! notification path goes through here).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;

/// What is to be opened.
#[derive(Clone, Debug, PartialEq)]
pub enum Open {
    /// A saved file: a video in Lastshot, anything else in its own app.
    Saved(PathBuf),
    /// A folder, in Explorer.
    Folder(PathBuf),
    /// A file selected in its folder ("Show in folder").
    Reveal(PathBuf),
    /// Lastshot's window.
    Main,
}

impl Open {
    /// The card's second line: what will open.
    pub fn words(&self) -> String {
        match self {
            Open::Saved(p) | Open::Folder(p) | Open::Reveal(p) => p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| p.display().to_string()),
            Open::Main => "Lastshot".into(),
        }
    }
}

/// The open waiting for the game to let go (the newest ask wins).
static PENDING: Mutex<Option<Open>> = Mutex::new(None);
static WATCHING: AtomicBool = AtomicBool::new(false);

/// A full-screen app holds the screen in front: Lastshot's own check for its
/// window (`main_blocked`) or anything covering that screen the way a game
/// does (the per-screen full-screen state, B1). The live hub asked for the
/// front: then it is Lastshot's own.
pub fn blocked() -> bool {
    if crate::snip::front_asked() {
        return false;
    }
    crate::startup::main_blocked().is_some() || crate::countdown_overlay::game_covers(crate::save_card::front_screen())
}

/// What to do with an ask: open now, or wait for the game.
pub fn now_or_later(blocked: bool) -> bool {
    !blocked
}

/// Opens `what` now, or when the game lets go. True when it opened now.
pub fn open(app: &AppHandle, what: Open) -> bool {
    if now_or_later(blocked()) {
        open_now(app, &what);
        return true;
    }
    let name = what.words();
    log::info!("[open] a full-screen app is in front: {name} opens when it lets go");
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some(what);
    crate::save_card::waiting_open(app, &name);
    watch(app);
    false
}

/// The user asked for it with a click (the tray icon, its menu, a
/// notification's button): opens now, even with a full-screen game in front.
/// An open still waiting for the game is dropped (the newest ask wins).
pub fn open_asked(app: &AppHandle, what: Open) {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).take();
    if blocked() {
        log::info!("[open] asked with a click over a full-screen app: {} opens now", what.words());
    }
    match what {
        Open::Main => crate::startup::show_main_asked(app),
        Open::Saved(ref p) if crate::tray_recent::is_video(p) && p.is_file() => {
            crate::files::request_open(app, p.display().to_string());
            crate::startup::show_main_asked(app);
        }
        other => open_now(app, &other),
    }
}

/// Whether an open waits for the game now.
pub fn pending() -> Option<Open> {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The only place that really opens anything for a game path.
fn open_now(app: &AppHandle, what: &Open) {
    use tauri_plugin_opener::OpenerExt;
    match what {
        Open::Saved(p) => {
            if !p.is_file() {
                crate::save_card::info(app, "Not there any more", &what.words());
                return;
            }
            if crate::tray_recent::is_video(p) {
                crate::files::request_open(app, p.display().to_string());
                crate::startup::show_main(app);
            } else {
                let _ = app.opener().open_path(p.display().to_string(), None::<&str>);
            }
        }
        Open::Folder(d) => {
            let _ = std::fs::create_dir_all(d);
            let _ = app.opener().open_path(d.display().to_string(), None::<&str>);
        }
        Open::Reveal(p) => {
            if p.exists() {
                let _ = app.opener().reveal_item_in_dir(p);
            } else {
                // Gone since: its folder, if that is still there.
                match p.parent().filter(|d| d.is_dir()) {
                    Some(d) => {
                        let _ = app.opener().open_path(d.display().to_string(), None::<&str>);
                    }
                    None => {
                        crate::save_card::info(app, "Not there any more", &what.words());
                    }
                }
            }
        }
        Open::Main => crate::startup::show_main(app),
    }
}

/// Twice a second: has the game let go of the screen in front (for a whole
/// second)? Then the waiting open happens. Dropped after 2 h.
fn watch(app: &AppHandle) {
    if WATCHING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    std::thread::Builder::new()
        .name("lastshot-open-later".into())
        .spawn(move || {
            let start = Instant::now();
            let mut free_since: Option<Instant> = None;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if start.elapsed() >= Duration::from_secs(7200) {
                    log::info!("[open] the game held the screen for 2 h: the waiting open is dropped");
                    PENDING.lock().unwrap_or_else(|e| e.into_inner()).take();
                    break;
                }
                if blocked() {
                    free_since = None;
                    continue;
                }
                if free_since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(1) {
                    break;
                }
            }
            WATCHING.store(false, Ordering::Release);
            let what = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(what) = what {
                let a = app.clone();
                let _ = app.run_on_main_thread(move || open_now(&a, &what));
            }
        })
        .map_err(|_| WATCHING.store(false, Ordering::Release))
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ask_over_a_full_screen_game_waits_and_says_what() {
        assert!(now_or_later(false), "no game in front: opens at once");
        assert!(!now_or_later(true), "a full-screen game in front: waits");
        assert_eq!(Open::Saved(PathBuf::from(r"D:\Clips\Valorant\ace.mp4")).words(), "ace.mp4");
        assert_eq!(Open::Folder(PathBuf::from(r"D:\Clips")).words(), "Clips");
        assert_eq!(Open::Main.words(), "Lastshot");
    }

    /// Every path that starts from a key, the tray or a notification opens
    /// through `open` above, never straight: a window or another app's
    /// window over a full-screen game would minimise it (spec
    /// capture-saved-notice A29; safety: nothing activates over a game).
    /// Every source file is read, so a new file is held to it too; the only
    /// exceptions are listed with why (reached only from Lastshot's own
    /// window, or already behind a full-screen check).
    #[test]
    fn no_game_path_opens_anything_directly() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        // Every way to open a file, a folder, a page or a window, built from
        // parts so these lines do not count themselves.
        let ways: Vec<String> = vec![
            // `.open_path(` alone: rustfmt puts `app.opener()` and the call
            // on separate lines when they are long.
            [".open", "_path("].concat(),
            [".open", "_url("].concat(),
            ["reveal_item", "_in_dir("].concat(),
            ["Command::new(\"", "explorer"].concat(),
            ["Shell", "Execute"].concat(),
            ["\"/c\", \"", "start\""].concat(),
            ["show_", "main("].concat(),
        ];
        // (file, how many, why it is not a game path)
        let allowed: &[(&str, usize, &str)] = &[
            ("open_safe.rs", 6, "the one opener"),
            ("startup.rs", 1, "show_main itself (it refuses over a full-screen app)"),
            ("commands.rs", 7, "commands from Lastshot's own pages: Show in folder, open the save folder, open a clip in another app, a link, the releases page, the Recycle Bin"),
            ("errors.rs", 1, "a link button in Lastshot's window"),
            ("notes.rs", 1, "a link in a note, in Lastshot's window"),
            ("updater.rs", 4, "the update card in Lastshot's window: release page, the download in its folder, the installer"),
            ("about.rs", 1, "Open data folder, in Lastshot's window"),
            ("logs.rs", 1, "Open log folder, in Lastshot's window"),
            ("assoc.rs", 1, "Default apps, a button in Lastshot's window"),
            ("hotkeys.rs", 2, "a save's raise (behind safe_to_raise) and the Print Screen page, a command from Settings"),
            ("cli.rs", 1, "a second launch with --show"),
            ("shell.rs", 4, "moving windows and tabs between Lastshot's own windows"),
            ("recording.rs", 1, "the bar's own button (a command; show_main refuses over a game)"),
            ("snip.rs", 11, "the hub gives the main window back only when it was in front before (restore_main); Open the Screenshots folder, a command from Lastshot's pages"),
        ];
        let mut found: Vec<String> = Vec::new();
        let mut counts: std::collections::BTreeMap<String, usize> = Default::default();
        fn walk(d: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let mut files = Vec::new();
        walk(&root, &mut files);
        assert!(files.len() > 50, "the sources were found");
        for f in &files {
            let name = f.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
            let text = std::fs::read_to_string(f).unwrap();
            for (i, line) in text.lines().enumerate() {
                let t = line.trim_start();
                if t.starts_with("//") {
                    continue;
                }
                for w in &ways {
                    if line.contains(w.as_str()) {
                        *counts.entry(name.clone()).or_default() += 1;
                        found.push(format!("{name}:{}: {}", i + 1, t));
                    }
                }
            }
        }
        let mut wrong = Vec::new();
        for (name, n) in &counts {
            let ok = allowed.iter().find(|a| a.0 == name).map_or(0, |a| a.1);
            if *n != ok {
                wrong.push(format!("{name}: {n} (allowed {ok})"));
            }
        }
        for (name, ok, _) in allowed {
            if *ok > 0 && !counts.contains_key(*name) {
                wrong.push(format!("{name}: 0 (allowed {ok}: lower the list)"));
            }
        }
        assert!(
            wrong.is_empty(),
            "a key, tray or notification path opens something directly; use open_safe::open (or, for Lastshot's own window only, list it here with why):\n{}\n\n{}",
            wrong.join("\n"),
            found.join("\n")
        );
    }
}
