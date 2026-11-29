//! Memory of the web views while nobody looks at them.
//!
//! Each Lastshot window is a WebView2 with its own renderer. One that is
//! minimized or hidden asks WebView2 for its low memory target: it may trim
//! caches and page memory out (Microsoft's advice for inactive views); it
//! gets its normal target back as soon as it is on screen again. The page
//! keeps running, so nothing reloads and no state is lost.

use std::collections::HashMap;

use parking_lot::Mutex;
use tauri::{Manager, WindowEvent};

/// Windows currently set to low, by label.
static LOW: Mutex<Option<HashMap<String, bool>>> = Mutex::new(None);

/// Asks WebView2 to keep the window's memory low (`true`) or normal.
pub fn set_low(win: &tauri::WebviewWindow, low: bool) {
    {
        let mut m = LOW.lock();
        let m = m.get_or_insert_with(HashMap::new);
        if m.get(win.label()).copied() == Some(low) {
            return;
        }
        m.insert(win.label().to_string(), low);
    }
    #[cfg(windows)]
    let _ = win.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core_061::Interface;
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
            let _ = c19.SetMemoryUsageTargetLevel(if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL });
        }
    });
}

/// Window events (all windows): minimized → low, back on screen → normal.
pub fn on_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::Resized(_) => {
            let Some(w) = window.app_handle().get_webview_window(window.label()) else { return };
            let minimized = w.is_minimized().unwrap_or(false);
            set_low(&w, minimized);
        }
        WindowEvent::Focused(true) => {
            if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                set_low(&w, false);
            }
        }
        WindowEvent::Destroyed => {
            if let Some(m) = LOW.lock().as_mut() {
                m.remove(window.label());
            }
        }
        _ => {}
    }
}
