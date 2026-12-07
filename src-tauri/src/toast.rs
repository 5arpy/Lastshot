//! Every Windows notification Lastshot sends goes through here, so one rule
//! covers them all: silent unless the user turned "Windows notifications make
//! a sound" on (Settings > Replay and clips). A save chime or a ding on every
//! Alt+C is never a surprise.

use tauri::{AppHandle, Manager};

/// The sound setting (default off).
pub fn sound_on(app: &AppHandle) -> bool {
    app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().notify_sound).unwrap_or(false)
}

/// Whether good news ("Clip saved") shows as a notification (Settings > App > Notifications; default on).
pub fn info_on(app: &AppHandle) -> bool {
    app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().notify_info).unwrap_or(true)
}

/// Shows a notification: silent unless the setting says otherwise. Never
/// takes the focus. Test copies show nothing.
pub fn show(app: &AppHandle, title: &str, body: &str) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    show_now(app, title, body);
}

/// Like `show` for news that can wait ("Clip saved", what happened while you
/// played). A Windows notification is drawn by Windows, not by a window of
/// ours, so it cannot be left out of a capture the way the control bar and
/// the frames are (SetWindowDisplayAffinity only works on our own windows):
/// while the screen is being recorded it would be filmed. So it waits and
/// shows once the recording ends or is discarded. Errors always use `show`:
/// they appear at once, filmed or not. Our own cards (the in-app toast, the
/// control bar) are excluded from captures already.
pub fn show_info(app: &AppHandle, title: &str, body: &str) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    // "Tell me about what went fine" is off: only problems (`show`) get through.
    if !info_on(app) {
        return;
    }
    if hold(app, title, body) {
        return;
    }
    show_now(app, title, body);
}

/// Why a notification waits now (one place for every notice, T71): a
/// recording runs (it would be filmed), or Discord streams the screen and the
/// user keeps notifications quiet then (`discord_hide_toasts_streaming`, default on:
/// viewers would see it). None = show now.
pub fn hold_reason(app: &AppHandle) -> Option<&'static str> {
    let state = app.try_state::<crate::commands::AppState>()?;
    if state.engine.recording_status().is_some() {
        return Some("the recording ends");
    }
    if state.settings.read().discord_hide_toasts_streaming && crate::discord::streaming() {
        return Some("Discord stops streaming");
    }
    None
}

/// Keeps the notification for later when a reason holds; true = held.
fn hold(app: &AppHandle, title: &str, body: &str) -> bool {
    let Some(until) = hold_reason(app) else { return false };
    HELD.lock().unwrap_or_else(|e| e.into_inner()).push((title.to_string(), body.to_string()));
    log::info!("[toast] held until {until}: {title}");
    true
}

/// `show_info` for a saved file: clicking the notification opens it (a clip in
/// Lastshot, a picture in its app) and a "Show in folder" button selects it in
/// Explorer. The path is dropped when the notification has to wait for a
/// recording to end (the held ones are merged into one).
pub fn show_info_file(app: &AppHandle, title: &str, body: &str, path: Option<&str>) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    if !info_on(app) {
        return;
    }
    if hold(app, title, body) {
        return;
    }
    show_toast(app, title, body, path);
}

/// Notifications held back while a recording ran.
static HELD: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

/// What to show for a list of held notifications: one as it is; several as
/// the newest 8 under one title, with "and N more" for the rest.
fn held_text(held: &[(String, String)]) -> Option<(String, String)> {
    match held.len() {
        0 => None,
        1 => Some(held[0].clone()),
        n => {
            let skip = n.saturating_sub(8);
            let mut lines: Vec<String> = held[skip..].iter().map(|(t, b)| format!("{t}: {b}")).collect();
            if skip > 0 {
                lines.insert(0, format!("and {skip} more"));
            }
            Some((HELD_TITLE.into(), lines.join("\n")))
        }
    }
}

/// Notifications are waiting (the presence tick shows them once no reason
/// holds any more, whatever ended the wait).
pub fn has_held() -> bool {
    !HELD.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
}

/// The title over several held notifications (a recording or a stream).
pub const HELD_TITLE: &str = "While you were busy";

/// Shows what was held back (during a recording or a Discord stream), as one
/// notification; nothing while another reason still holds (a recording ended
/// but the stream goes on: they wait for that too).
pub fn show_held(app: &AppHandle) {
    if let Some(until) = hold_reason(app) {
        let n = HELD.lock().unwrap_or_else(|e| e.into_inner()).len();
        if n > 0 {
            log::info!("[toast] {n} held notification(s) keep waiting until {until}");
        }
        return;
    }
    let held: Vec<(String, String)> = std::mem::take(&mut *HELD.lock().unwrap_or_else(|e| e.into_inner()));
    if let Some((t, b)) = held_text(&held) {
        show_now(app, &t, &b);
    }
}

#[cfg(test)]
mod tests {
    use super::held_text;

    #[test]
    fn held_notifications_collapse_and_keep_the_newest() {
        assert!(held_text(&[]).is_none());
        let one = vec![("A".to_string(), "a".to_string())];
        assert_eq!(held_text(&one).unwrap().0, "A");
        let many: Vec<(String, String)> = (0..11).map(|i| (format!("T{i}"), "b".to_string())).collect();
        let (_, body) = held_text(&many).unwrap();
        assert!(body.starts_with("and 3 more"));
        assert!(body.contains("T10") && !body.contains("T2:"));
    }
}

static IDENTITY_OK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn show_now(app: &AppHandle, title: &str, body: &str) {
    show_toast(app, title, body, None);
}

/// The action id of the notification's button.
const ACT_FOLDER: &str = "folder";

/// Opens a saved file the way a Recent entry does: a clip in Lastshot, a
/// picture in its own app.
fn open_saved(app: &AppHandle, p: &std::path::Path) {
    if !p.is_file() {
        return;
    }
    // A click on a notification is the user's own ask (made with the mouse,
    // out of the game): it opens now, Lastshot on a screen free of the game.
    crate::open_safe::open_asked(app, crate::open_safe::Open::Saved(p.to_path_buf()));
}


/// Makes Windows show "Lastshot" with our icon for every notification, also
/// for the portable exe (which has no installer to register us): a per-user
/// AppUserModelId in HKCU, no admin needed. Called once at start-up.
#[cfg(windows)]
pub fn register_identity(app: &AppHandle) {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ};
    if std::env::var_os("LASTSHOT_TEST_INSTANCE").is_some() {
        return;
    }
    let id = app.config().identifier.clone();
    let icon = crate::paths::app_file("toast-icon.png");
    if std::fs::metadata(&icon).map(|m| m.len()).unwrap_or(0) == 0 {
        let _ = std::fs::write(&icon, include_bytes!("../icons/128x128.png"));
    }
    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let bytes = |w: &[u16]| -> Vec<u8> { w.iter().flat_map(|c| c.to_le_bytes()).collect() };
    unsafe {
        let mut key = HKEY::default();
        let sub = wide(&format!("Software\\Classes\\AppUserModelId\\{id}"));
        if RegCreateKeyExW(HKEY_CURRENT_USER, PCWSTR(sub.as_ptr()), 0, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut key, None).is_err() {
            log::warn!("[toast] the notification identity could not be registered");
            return;
        }
        let mut ok = true;
        for (name, val) in [("DisplayName", "Lastshot".to_string()), ("IconUri", icon.display().to_string())] {
            let n = wide(name);
            let v = bytes(&wide(&val));
            ok &= RegSetValueExW(key, PCWSTR(n.as_ptr()), 0, REG_SZ, Some(&v)).is_ok();
        }
        let _ = RegCloseKey(key);
        IDENTITY_OK.store(ok, std::sync::atomic::Ordering::Relaxed);
    }
}

#[cfg(not(windows))]
pub fn register_identity(_app: &AppHandle) {}

fn show_toast(app: &AppHandle, title: &str, body: &str, file: Option<&str>) {
    // An error's tag line (kind and raw code) is for the app's own cards.
    let (title, body) = (crate::errors::plain(title), crate::errors::plain(body));
    let loud = sound_on(app);
    #[cfg(windows)]
    {
        use tauri_winrt_notification::{Sound, Toast};
        // Our own id, registered per user at start-up (`register_identity`), so
        // the installed and the portable exe both say "Lastshot" with our icon.
        // If that could not be written, PowerShell's id is the one Windows
        // always accepts.
        let id = if IDENTITY_OK.load(std::sync::atomic::Ordering::Relaxed) {
            app.config().identifier.clone()
        } else {
            "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe".to_string()
        };
        let mut toast = Toast::new(&id).title(title).text1(body).sound(if loud { Some(Sound::Default) } else { None });
        if let Some(f) = file.filter(|f| !f.is_empty()) {
            let p = std::path::PathBuf::from(f);
            let h = app.clone();
            toast = toast.add_button("Show in folder", ACT_FOLDER).on_activated(move |act| {
                if act.as_deref() == Some(ACT_FOLDER) {
                    crate::open_safe::open_asked(&h, crate::open_safe::Open::Reveal(p.clone()));
                } else {
                    open_saved(&h, &p);
                }
                Ok(())
            });
        }
        let r = toast.show();
        if let Err(e) = r {
            log::warn!("[lastshot] notification not shown: {e:?}");
        }
    }
    #[cfg(not(windows))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = loud;
        let _ = app.notification().builder().title(title).body(body).show();
    }
}
