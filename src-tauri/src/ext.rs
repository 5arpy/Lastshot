//! Extension points the Lastshot Plus / Pro overlay fills in (`--features pro`,
//! see `pro/mod.rs` in the private repo). Each one is a no-op in the free
//! build, so the calling code is the same in both. (The generic seam is
//! `lib.rs`'s `pro` module: init, command routing, quit.)

/// Studio layers follow the recording state and the "Show layers" setting.
pub fn studio_sync(app: &tauri::AppHandle) {
    #[cfg(feature = "pro")]
    crate::pro::studio::sync(app);
    #[cfg(not(feature = "pro"))]
    let _ = app;
}

/// A window that may use the camera (Studio's webcam layer).
pub fn allow_camera(win: &tauri::WebviewWindow) {
    #[cfg(feature = "pro")]
    crate::pro::studio::allow_camera(win);
    #[cfg(not(feature = "pro"))]
    let _ = win;
}

/// Once the app is up (after the recordings cut off last time are finished):
/// Studio loads its saved layers, the Files index loads after a quiet minute.
pub fn after_start(app: &tauri::AppHandle) {
    #[cfg(feature = "pro")]
    crate::pro::after_start(app);
    #[cfg(not(feature = "pro"))]
    let _ = app;
}

#[cfg(test)]
mod tests {
    /// A16 / A17: the free command table (`lib.rs`) names no Plus or Pro command and no overlay module.
    #[test]
    fn the_free_command_table_names_no_plus_command() {
        let lib = include_str!("lib.rs");
        for banned in [
            "studio::",
            "pc_index::",
            "audio_routing::vm_",
            "voicemeeter",
            "audio_guard::guard_log",
            "audio_guard::guard_export_log",
            "audio_guard::guard_snapshot",
            "plus-extras",
        ] {
            assert!(!lib.contains(banned), "lib.rs names {banned}");
        }
        // The returned basics are registered.
        for needed in ["snip::snip_scroll,", "snip::snip_qr,", "present::draw_bar_cmd,", "live_view::live_start,", "commands::get_discord_status,"] {
            assert!(lib.contains(needed), "lib.rs lost {needed}");
        }
    }
}
