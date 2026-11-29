//! Tray › Sound output and Microphone: pick the Windows default device
//! without opening Lastshot. The lists are read again when the mouse comes
//! over the tray icon (before its menu can open), so there is no timer.
//! A menu entry carries the device's own id, so a click never lands on a
//! different device when the list changed a moment before.

use parking_lot::Mutex;
use tauri::menu::{MenuItem, Submenu};
use tauri::{AppHandle, Wry};

static SUBS: Mutex<Option<[Submenu<Wry>; 2]>> = Mutex::new(None);
/// What each submenu shows now (None: never filled).
static SHOWN: Mutex<[Option<Vec<(String, String, bool)>>; 2]> = Mutex::new([None, None]);
static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Clears `BUSY` however the refresh ends (a panic included).
struct Busy;
impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, std::sync::atomic::Ordering::Release);
    }
}

const TITLES: [&str; 2] = ["Sound output", "Microphone"];

/// The two submenus (filled in the background).
pub fn menus(app: &AppHandle) -> tauri::Result<[Submenu<Wry>; 2]> {
    let mk = |i: usize| -> tauri::Result<Submenu<Wry>> {
        let none = MenuItem::with_id(app, format!("sound:{i}:none"), "Looking…", false, None::<&str>)?;
        Submenu::with_id_and_items(app, format!("sound{i}"), TITLES[i], true, &[&none])
    };
    let subs = [mk(0)?, mk(1)?];
    *SUBS.lock() = Some(subs.clone());
    refresh(app);
    Ok(subs)
}

fn label(name: &str, current: bool) -> String {
    // Menus treat & as an accelerator mark.
    let n = name.replace('&', "&&");
    if current {
        format!("\u{2713}  {n}")
    } else {
        format!("     {n}")
    }
}

/// Reads the devices again and rebuilds a submenu when its list changed.
pub fn refresh(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let _busy = Busy;
        let lists = [crate::audio_guard::tray_devices(0), crate::audio_guard::tray_devices(1)];
        for (i, list) in lists.into_iter().enumerate() {
            let changed = {
                let mut shown = SHOWN.lock();
                let c = shown[i].as_ref() != Some(&list);
                if c {
                    shown[i] = Some(list.clone());
                }
                c
            };
            if !changed {
                continue;
            }
            let Some(sub) = SUBS.lock().as_ref().map(|s| s[i].clone()) else { return };
            let h = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Ok(items) = sub.items() {
                    for it in items {
                        let _ = sub.remove(&it);
                    }
                }
                if list.is_empty() {
                    if let Ok(it) = MenuItem::with_id(&h, format!("sound:{i}:none"), "No device found", false, None::<&str>) {
                        let _ = sub.append(&it);
                    }
                }
                for (id, name, cur) in &list {
                    if let Ok(it) = MenuItem::with_id(&h, format!("sound:{i}:{id}"), label(name, *cur), true, None::<&str>) {
                        let _ = sub.append(&it);
                    }
                }
            });
        }
    });
}

/// A click on a device. False when `id` is not one of ours.
pub fn on_menu(app: &AppHandle, id: &str) -> bool {
    let Some(rest) = id.strip_prefix("sound:") else { return false };
    let mut p = rest.splitn(2, ':');
    let (Some(Ok(flow)), Some(dev)) = (p.next().map(str::parse::<u8>), p.next()) else { return true };
    if flow <= 1 && dev != "none" {
        crate::audio_guard::tray_switch(app, flow, dev);
    }
    true
}
