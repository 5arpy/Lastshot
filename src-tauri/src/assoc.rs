//! Lastshot in Windows' "Open with" list and Settings > Default apps.
//!
//! Per user (HKCU), no admin, and only for the types the viewer plays well.
//! Windows never lets an app make itself the default (the user chooses in
//! Settings), so this only *offers* Lastshot: a ProgID per kind, an
//! `OpenWithProgids` entry per extension, and the Capabilities that put
//! Lastshot in the Default apps list. The key list is built as a `.reg` text
//! (pure, tested) and imported with one `reg import`; removing it is the same
//! text with `-` deletions, so uninstall and "off" leave nothing behind.

use std::path::Path;

pub const VIDEO: [&str; 5] = ["mp4", "mov", "mkv", "webm", "m4v"];
pub const AUDIO: [&str; 7] = ["mp3", "wav", "flac", "m4a", "aac", "ogg", "opus"];
pub const IMAGE: [&str; 7] = ["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"];

const APP: &str = "Lastshot";
const PROG_VIDEO: &str = "Lastshot.Video";
const PROG_AUDIO: &str = "Lastshot.Audio";
const PROG_IMAGE: &str = "Lastshot.Image";
const CAPS: &str = r"Software\Lastshot\Capabilities";
const CLASSES: &str = r"HKEY_CURRENT_USER\Software\Classes";

pub const DESCRIPTION: &str = "Free instant replay, screen recording and snipping for Windows. Press a key and the last minute is saved.";

/// Every extension we offer, each with its ProgID.
pub fn types() -> Vec<(&'static str, &'static str)> {
    let mut v: Vec<(&str, &str)> = Vec::new();
    v.extend(VIDEO.iter().map(|e| (*e, PROG_VIDEO)));
    v.extend(AUDIO.iter().map(|e| (*e, PROG_AUDIO)));
    v.extend(IMAGE.iter().map(|e| (*e, PROG_IMAGE)));
    v
}

fn q(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The `.reg` text that adds (or, with `on` false, removes) every key.
/// `verb` also adds the right-click "Open with Lastshot" on each type.
pub fn reg_text(exe: &Path, on: bool, verb: bool) -> String {
    let exe_s = exe.to_string_lossy().to_string();
    let cmd = format!("\"{exe_s}\" \"%1\"");
    let mut o = String::from("Windows Registry Editor Version 5.00\r\n\r\n");
    let progs = [(PROG_VIDEO, "Lastshot video"), (PROG_AUDIO, "Lastshot audio"), (PROG_IMAGE, "Lastshot picture")];
    if on {
        for (id, name) in progs {
            o += &format!("[{CLASSES}\\{id}]\r\n@={}\r\n\r\n", q(name));
            o += &format!("[{CLASSES}\\{id}\\DefaultIcon]\r\n@={}\r\n\r\n", q(&format!("{exe_s},0")));
            o += &format!("[{CLASSES}\\{id}\\shell\\open\\command]\r\n@={}\r\n\r\n", q(&cmd));
        }
        for (ext, prog) in types() {
            o += &format!("[{CLASSES}\\.{ext}\\OpenWithProgids]\r\n{}=hex(0):\r\n\r\n", q(prog));
        }
        let caps = format!(r"HKEY_CURRENT_USER\{CAPS}");
        o += &format!("[{caps}]\r\n\"ApplicationName\"={}\r\n\"ApplicationDescription\"={}\r\n\r\n", q(APP), q(DESCRIPTION));
        o += &format!("[{caps}\\FileAssociations]\r\n");
        for (ext, prog) in types() {
            o += &format!("{}={}\r\n", q(&format!(".{ext}")), q(prog));
        }
        o += "\r\n";
        o += &format!("[HKEY_CURRENT_USER\\Software\\RegisteredApplications]\r\n{}={}\r\n\r\n", q(APP), q(CAPS));
    } else {
        for (id, _) in progs {
            o += &format!("[-{CLASSES}\\{id}]\r\n\r\n");
        }
        for (ext, prog) in types() {
            o += &format!("[{CLASSES}\\.{ext}\\OpenWithProgids]\r\n{}=-\r\n\r\n", q(prog));
        }
        o += "[-HKEY_CURRENT_USER\\Software\\Lastshot]\r\n\r\n";
        o += &format!("[HKEY_CURRENT_USER\\Software\\RegisteredApplications]\r\n{}=-\r\n\r\n", q(APP));
    }
    for (ext, _) in types() {
        let key = format!("{CLASSES}\\SystemFileAssociations\\.{ext}\\shell\\{APP}");
        if on && verb {
            o += &format!("[{key}]\r\n@={}\r\n\"Icon\"={}\r\n\r\n[{key}\\command]\r\n@={}\r\n\r\n", q("Open with Lastshot"), q(&exe_s), q(&cmd));
        } else {
            o += &format!("[-{key}]\r\n\r\n");
        }
    }
    o
}

/// Imports a `.reg` text (UTF-16 with a BOM, so any path survives).
#[cfg(windows)]
fn import(text: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // The start-up refresh and a settings change share one temp file: one import at a time.
    static ONE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _one = ONE.lock();
    let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
    bytes.extend(text.encode_utf16().flat_map(|c| c.to_le_bytes()));
    let file = crate::paths::app_file("file-types.reg");
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    let ok = std::process::Command::new("reg").arg("import").arg(&file).creation_flags(0x0800_0000).status().map_err(|e| e.to_string())?.success();
    let _ = std::fs::remove_file(&file);
    if ok {
        notify();
        Ok(())
    } else {
        Err("Windows refused the change".into())
    }
}

/// Tells Explorer the associations changed, so menus update without a restart.
#[cfg(windows)]
fn notify() {
    use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

/// A test copy never touches the file types: they are the real user's, and
/// would end up pointing at a test exe.
pub fn blocked() -> bool {
    blocked_for(std::env::var_os("LASTSHOT_TEST_INSTANCE").is_some() || crate::startup::is_test_instance())
}

fn blocked_for(test_copy: bool) -> bool {
    test_copy
}

fn marker() -> std::path::PathBuf {
    crate::paths::app_file("file-types-exe.txt")
}

/// Offers (or withdraws) Lastshot for the media types, with or without the
/// right-click entry. Remembers which exe it registered.
pub fn apply(on: bool, verb: bool) -> Result<(), String> {
    if blocked() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        import(&reg_text(&exe, on, verb))?;
        if on {
            let _ = std::fs::write(marker(), exe.to_string_lossy().as_bytes());
        } else {
            let _ = std::fs::remove_file(marker());
        }
    }
    #[cfg(not(windows))]
    let _ = (on, verb);
    Ok(())
}

/// Whether our ProgID key is still in the user's hive.
#[cfg(windows)]
fn keys_present() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ};
    let mut key = HKEY::default();
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, w!(r"Software\Classes\Lastshot.Video"), 0, KEY_READ, &mut key).is_ok() {
            let _ = RegCloseKey(key);
            true
        } else {
            false
        }
    }
}

#[cfg(not(windows))]
fn keys_present() -> bool {
    true
}

/// At start-up: a portable copy that moved (or an update that changed the
/// path) registers again, so the entries never point at a missing exe.
pub fn refresh_if_moved(on: bool, verb: bool) {
    if !on || blocked() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let was = std::fs::read_to_string(marker()).unwrap_or_default();
    // Also when the keys are gone while the marker is not: an installer update runs the old uninstall hook first.
    if was != exe.to_string_lossy() || !keys_present() {
        if let Err(e) = apply(true, verb) {
            log::warn!("[assoc] could not register the file types: {e}");
        }
    }
}

/// Opens Settings > Default apps, on the user's click only.
#[tauri::command]
pub fn open_default_apps() -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let run = |uri: &str| std::process::Command::new("cmd").args(["/c", "start", "", uri]).creation_flags(0x0800_0000).status().map(|s| s.success()).unwrap_or(false);
        if !run("ms-settings:defaultapps?registeredAppUser=Lastshot") {
            run("ms-settings:defaultapps");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_every_type_under_the_user_hive_only() {
        let t = reg_text(Path::new(r"C:\Apps\Lastshot.exe"), true, true);
        assert!(t.starts_with("Windows Registry Editor Version 5.00"));
        assert!(!t.contains("HKEY_LOCAL_MACHINE"));
        for (ext, prog) in types() {
            assert!(t.contains(&format!(".{ext}\\OpenWithProgids]")), "{ext}");
            assert!(t.contains(&format!("\".{ext}\"=\"{prog}\"")), "{ext}");
        }
        assert!(t.contains(r#"@="\"C:\\Apps\\Lastshot.exe\" \"%1\"""#));
        assert!(t.contains("RegisteredApplications"));
        assert!(t.contains(r"SystemFileAssociations\.mkv\shell\Lastshot"));
    }

    #[test]
    fn removing_leaves_nothing_and_only_deletes() {
        let t = reg_text(Path::new(r"C:\Apps\Lastshot.exe"), false, false);
        assert!(t.contains("[-HKEY_CURRENT_USER\\Software\\Lastshot]"));
        assert!(t.contains("\"Lastshot.Video\"=-"));
        assert!(t.contains(r"[-HKEY_CURRENT_USER\Software\Classes\SystemFileAssociations\.mp4\shell\Lastshot]"));
        assert!(!t.contains("command"));
    }

    #[test]
    fn a_test_copy_never_registers() {
        assert!(blocked_for(true));
        assert!(!blocked_for(false));
        // The real entry points all go through the guard.
        let src = include_str!("assoc.rs");
        assert!(src.matches("if blocked()").count() >= 1 && src.contains("|| blocked()"));
    }

    #[test]
    fn it_only_adds_to_the_lists_and_never_sets_a_default() {
        let t = reg_text(Path::new(r"C:\L.exe"), true, true);
        // Nothing is written on an extension's own key (that value is the user's chosen default) and no UserChoice.
        assert!(!t.contains("UserChoice"));
        for (ext, _) in types() {
            assert!(!t.contains(&format!("Classes\\.{ext}]")), "{ext}");
        }
    }

    #[test]
    fn right_click_entry_is_optional() {
        let t = reg_text(Path::new(r"C:\a\L.exe"), true, false);
        assert!(t.contains(r"[-HKEY_CURRENT_USER\Software\Classes\SystemFileAssociations\.mp4\shell\Lastshot]"));
        assert!(!t.contains(r"\command]\r\n@=" ) || t.contains("shell\\open\\command"));
    }
}
