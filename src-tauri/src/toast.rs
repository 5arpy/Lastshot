//! Every Windows notification Lastshot sends goes through here, so one rule
//! covers them all: silent unless the user turned "Windows notifications make
//! a sound" on (Settings > Replay and clips). A save chime or a ding on every
//! Alt+C is never a surprise.

use tauri::{AppHandle, Manager};

/// The sound setting (default off).
pub fn sound_on(app: &AppHandle) -> bool {
    app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().notify_sound).unwrap_or(false)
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
    if app.try_state::<crate::commands::AppState>().is_some_and(|s| s.engine.recording_status().is_some()) {
        HELD.lock().unwrap_or_else(|e| e.into_inner()).push((title.to_string(), body.to_string()));
        log::info!("[toast] held until the recording ends: {title}");
        return;
    }
    show_now(app, title, body);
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
            Some(("While you recorded".into(), lines.join("\n")))
        }
    }
}

/// Shows what was held back during a recording, as one notification.
pub fn show_held(app: &AppHandle) {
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

fn show_now(app: &AppHandle, title: &str, body: &str) {
    // An error's tag line (kind and raw code) is for the app's own cards.
    let (title, body) = (crate::errors::plain(title), crate::errors::plain(body));
    let loud = sound_on(app);
    #[cfg(windows)]
    {
        use tauri_winrt_notification::{Sound, Toast};
        let installed = std::env::current_exe()
            .ok()
            .and_then(|p| p.to_str().map(|s| s.to_ascii_lowercase()))
            .is_some_and(|p| p.contains("\\program files"));
        // A portable exe borrows PowerShell's id, which Windows always accepts.
        let id = if installed {
            app.config().identifier.clone()
        } else {
            "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe".to_string()
        };
        let r = Toast::new(&id)
            .title(title)
            .text1(body)
            .sound(if loud { Some(Sound::Default) } else { None })
            .show();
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
