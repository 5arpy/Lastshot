//! Global shortcut registration.
//!
//! `Alt + C`       ➜ flush the rolling buffer to disk (the money shortcut)
//! `Alt + Shift+C` ➜ arm / disarm the buffer
//!
//! The handler must return in microseconds: it does nothing but kick a task on
//! the async runtime, otherwise Windows would consider the hook unresponsive
//! and silently unregister it mid-game.

use std::str::FromStr;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::commands::{AppState, EVT_ERROR, EVT_HOTKEY};
use crate::media::recorder::ClipWriteResult;

pub fn parse(accelerator: &str) -> Result<Shortcut, String> {
    Shortcut::from_str(accelerator)
        .map_err(|e| format!("invalid shortcut '{accelerator}': {e}"))
}

/// `validate` for the key of one action ("save", "snip-area", "save-1"...).
/// Print Screen on its own (it types nothing) is allowed for the snip keys
/// only; every other action needs a modifier.
pub fn validate_for(action: &str, accelerator: &str) -> Result<Shortcut, String> {
    if action.starts_with("snip") && is_bare_print_screen(accelerator) {
        return parse(accelerator);
    }
    validate(accelerator)
}

/// Parses + rejects combos that Windows would treat as dangerous (a bare key
/// with no modifier can hijack typing in every app).
pub fn validate(accelerator: &str) -> Result<Shortcut, String> {
    if let Some(name) = os_reserved(accelerator) {
        return Err(format!(
            "Windows uses {name} for itself, so Lastshot cannot take it. Pick another key."
        ));
    }
    let sc = parse(accelerator)?;
    let lower = accelerator.to_ascii_lowercase();
    let has_modifier = [
        "alt", "ctrl", "control", "shift", "super", "win", "cmd", "meta", "option", "command",
    ]
    .iter()
    .any(|m| lower.contains(m));
    if !has_modifier {
        return Err(format!(
            "'{accelerator}' needs a modifier (Alt, Ctrl, Shift or Win), because Windows reserves bare keys for typing"
        ));
    }
    Ok(sc)
}

/// The name of the combo when Windows keeps it for itself (it never reaches an
/// app, or taking it would break the system), else None.
fn os_reserved(accelerator: &str) -> Option<&'static str> {
    let mut mods: Vec<&str> = Vec::new();
    let mut key = String::new();
    for part in accelerator.split('+') {
        let p = part.trim().to_ascii_lowercase();
        match p.as_str() {
            "super" | "win" | "cmd" | "meta" | "command" => mods.push("win"),
            "ctrl" | "control" => mods.push("ctrl"),
            "alt" | "option" => mods.push("alt"),
            "shift" => mods.push("shift"),
            _ => key = p,
        }
    }
    mods.sort_unstable();
    mods.dedup();
    let key = match key.as_str() {
        "escape" => "esc",
        "del" => "delete",
        k => k,
    };
    match (mods.as_slice(), key) {
        (["win"], "g") => Some("Win+G"),
        (["win"], "d") => Some("Win+D"),
        (["win"], "l") => Some("Win+L"),
        (["shift", "win"], "s") => Some("Win+Shift+S"),
        (["ctrl", "shift"], "esc") => Some("Ctrl+Shift+Esc"),
        (["alt", "ctrl"], "delete") => Some("Ctrl+Alt+Del"),
        (["alt"], "tab") => Some("Alt+Tab"),
        (["alt"], "f4") => Some("Alt+F4"),
        _ => None,
    }
}

/// The capture hub's key by default. Ctrl+Alt+S is out of a game's way (no
/// game binds it; plain Alt+S is a voice or menu key in some), but Ctrl+Alt
/// is AltGr on many keyboards, and where AltGr+S types a letter (Romanian ș,
/// Polish ś...) taking it would stop that letter in every app: Alt+S then.
pub const HUB_KEY: &str = "Ctrl+Alt+S";
pub const HUB_KEY_ALTGR: &str = "Alt+S";

pub fn default_hub_key() -> &'static str {
    if altgr_types(0x53) {
        HUB_KEY_ALTGR
    } else {
        HUB_KEY
    }
}

/// About the hub key on this PC's keyboards (None: nothing to say). With
/// `key` Ctrl+Alt+S: a warning when it is AltGr+S on a layout that types a
/// letter with it (the key would stop that letter). Otherwise why the
/// default here is Alt+S.
#[tauri::command]
pub fn hub_key_note(key: Option<String>) -> Option<String> {
    let (name, ch) = altgr_layout(0x53)?;
    if key.as_deref().is_some_and(|k| k.trim().eq_ignore_ascii_case(HUB_KEY)) {
        return Some(format!("On your {name} keyboard Ctrl+Alt+S is AltGr+S, which types \"{ch}\": while that keyboard is on, this key stops \"{ch}\" from being typed. Choose another key if you type it."));
    }
    Some(format!("Ctrl+Alt+S is AltGr+S, which types \"{ch}\" on your {name} keyboard, so the default here is {HUB_KEY_ALTGR}."))
}

/// Whether AltGr (Ctrl+Alt) with the key `vk` types a character on any
/// keyboard layout the user has installed.
pub fn altgr_types(vk: u16) -> bool {
    altgr_layout(vk).is_some()
}

/// The first installed keyboard layout where AltGr + `vk` types something:
/// its name and the character.
#[cfg(windows)]
fn altgr_layout(vk: u16) -> Option<(String, String)> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyboardLayoutList, MapVirtualKeyExW, ToUnicodeEx, HKL, MAPVK_VK_TO_VSC};
    unsafe {
        let n = GetKeyboardLayoutList(None);
        if n <= 0 {
            return None;
        }
        let mut list = vec![HKL::default(); n as usize];
        let n = GetKeyboardLayoutList(Some(&mut list)).max(0) as usize;
        // Ctrl, Alt and the right Alt down: AltGr as Windows sees it.
        let mut state = [0u8; 256];
        for k in [0x11usize, 0x12, 0xA2, 0xA5] {
            state[k] = 0x80;
        }
        for hkl in &list[..n] {
            let sc = MapVirtualKeyExW(vk as u32, MAPVK_VK_TO_VSC, *hkl);
            let mut buf = [0u16; 8];
            // Flag 4: leave the keyboard state (dead keys) untouched.
            let got = ToUnicodeEx(vk as u32, sc, &state, &mut buf, 4, *hkl);
            if got != 0 {
                let ch = String::from_utf16_lossy(&buf[..got.unsigned_abs().min(8) as usize]);
                // Ctrl+letter control codes are not letters.
                if ch.chars().all(|c| c.is_control()) {
                    continue;
                }
                return Some((layout_name(*hkl), ch));
            }
        }
        None
    }
}

#[cfg(windows)]
fn layout_name(hkl: windows::Win32::UI::Input::KeyboardAndMouse::HKL) -> String {
    // The language half of the layout id, as a readable name where we know it.
    let lang = (hkl.0 as usize & 0xFFFF) as u16;
    match lang & 0x3FF {
        0x18 => "Romanian".into(),
        0x15 => "Polish".into(),
        0x05 => "Czech".into(),
        0x1B => "Slovak".into(),
        0x0E => "Hungarian".into(),
        0x24 => "Slovenian".into(),
        0x1A => "Croatian".into(),
        0x07 => "German".into(),
        0x0C => "French".into(),
        _ => format!("{lang:04x}"),
    }
}

#[cfg(not(windows))]
fn altgr_layout(_vk: u16) -> Option<(String, String)> {
    None
}

/// Test copies (LASTSHOT_TEST_INSTANCE=1) register no global shortcuts, so a
/// running test never takes Alt+C etc. from the user's own Lastshot.
pub(crate) fn test_instance() -> bool {
    std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1")
}

/// Registers the shortcuts, each on its own (one taken combo never blocks
/// the others), and keeps them working; see `hotkey_guard`. Test copies
/// register nothing (the guard checks that too).
pub fn register_all(app: &AppHandle, save: &str, toggle: &str, snip: &str, record: &str) {
    crate::hotkey_guard::start(
        app,
        &[("save", save.to_string()), ("toggle", toggle.to_string()), ("snip", snip.to_string()), ("record", record.to_string())],
    );
}

/// Registers the new combo (if different) and then drops the old one. Order
/// matters: registering first means a failed rebind (e.g. another app owns the
/// combo) leaves the previous hotkey intact instead of disabling it.
pub fn rebind(app: &AppHandle, previous: &str, next: &str) -> Result<(), String> {
    if test_instance() {
        return validate(next).map(|_| ()); // test copies register nothing
    }
    let gs = app.global_shortcut();
    let sc = validate(next)?;
    let prev_sc = parse(previous).ok();
    if prev_sc.as_ref() == Some(&sc) {
        return Ok(()); // nothing to do — same combo
    }
    gs.register(sc)
        .map_err(|e| format!("could not register {next}: {e}"))?;
    if let Some(prev) = prev_sc {
        if gs.is_registered(prev) {
            let _ = gs.unregister(prev);
        }
    }
    crate::hotkey_guard::rebound(previous, next);
    Ok(())
}

/// The name of the action that already uses `accel` (other than `me`), so
/// one combo never drives two things. Covers the four main shortcuts, the
/// mic-mute shortcut and the frames click-through shortcut.
pub fn used_by(app: &AppHandle, accel: &str, me: &str) -> Option<&'static str> {
    let want = parse(accel).ok()?;
    let st = app.try_state::<AppState>()?;
    // The one key table (keytable.rs): every Windows-wide key, set or not.
    // The frames store is read before the settings lock is taken (one lock order).
    let frames_key = crate::frames::frame_get_hotkey();
    let table = st.settings.read().with_frames_key(&frames_key);
    table
        .into_iter()
        .find(|k| k.id != me && !k.accel.is_empty() && parse(&k.accel).map(|s| s == want).unwrap_or(false))
        .map(|k| k.name)
}

/// Which extra save key (index into `save_keys`) is `shortcut`, if any.
fn extra_save_index(st: &AppState, shortcut: &Shortcut) -> Option<usize> {
    st.settings
        .read()
        .save_keys
        .iter()
        .position(|k| !k.key.is_empty() && parse(&k.key).map(|s| &s == shortcut).unwrap_or(false))
}


/// The single handler wired into the plugin builder.
/// The global-shortcut plugin's handler: hands the key to the "hotkeys"
/// thread and returns at once. The plugin runs its handler on the UI thread
/// while it holds its shortcut table's lock, so anything done inline that
/// registers or unregisters a key (or waits for the UI thread) deadlocks
/// the whole app (build 3287755 froze on Esc that way). One thread, in the
/// order the keys came.
pub fn dispatch(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    static TX: std::sync::OnceLock<std::sync::Mutex<std::sync::mpsc::Sender<(Shortcut, ShortcutState)>>> = std::sync::OnceLock::new();
    let tx = TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<(Shortcut, ShortcutState)>();
        let app = app.clone();
        let _ = std::thread::Builder::new().name("hotkeys".into()).spawn(move || {
            while let Ok((sc, st)) = rx.recv() {
                if st == ShortcutState::Pressed {
                    log::info!("[hotkeys] {} pressed", sc.into_string());
                }
                on_shortcut(&app, &sc, st);
            }
        });
        std::sync::Mutex::new(tx)
    });
    if let Ok(tx) = tx.lock() {
        if tx.send((*shortcut, state)).is_err() {
            log::warn!("[hotkeys] the hotkeys thread is gone: a key was dropped");
        }
    }
}

pub fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    if state != ShortcutState::Pressed {
        return;
    }

    let Some(app_state) = app.try_state::<AppState>() else {
        return;
    };
    // Read only the two hotkey strings — cloning the full Settings (which
    // includes Vec<CaptureProfile> and Vec<ProfileMapEntry>) on every global
    // shortcut event is wasteful and holds the read lock longer than needed.
    let (last_open, last_delete, card_hide) = {
        let s = app_state.settings.read();
        (s.hotkey_last_open.clone(), s.hotkey_last_delete.clone(), s.hotkey_card_hide.clone())
    };
    let is = |k: &str| !k.is_empty() && parse(k).map(|s| &s == shortcut).unwrap_or(false);
    let (save_key, toggle_key, snip_key, record_key, pause_key, mark_key, unmark_key, recmic_key) = {
        let s = app_state.settings.read();
        (
            s.hotkey_save.clone(),
            s.hotkey_toggle.clone(),
            s.hotkey_snip.clone(),
            s.hotkey_record.clone(),
            s.hotkey_pause.clone(),
            s.hotkey_mark.clone(),
            s.hotkey_unmark.clone(),
            s.hotkey_rec_mic.clone(),
        )
    };

    let save_matches = parse(&save_key)
        .map(|s| &s == shortcut)
        .unwrap_or(false);
    let toggle_matches = parse(&toggle_key)
        .map(|s| &s == shortcut)
        .unwrap_or(false);

    // A held key sends no repeats: the shortcuts are registered with
    // MOD_NOREPEAT (global-hotkey does it for every key, so does the guard's
    // probe), so one press is one event and a quick second press is real.
    if save_matches {
        let _ = app.emit(EVT_HOTKEY, save_key);
        trigger_save(app.clone());
    } else if let Some(i) = extra_save_index(&app_state, shortcut) {
        trigger_save_key(app.clone(), i);
    } else if toggle_matches {
        let _ = app.emit(EVT_HOTKEY, toggle_key);
        trigger_toggle(app.clone());
    } else if parse(&snip_key).map(|s| &s == shortcut).unwrap_or(false) {
        // The quick bar (or the hub, per Settings); pressed again, it closes
        // the bar, or steps the layer back to its hub, then closes it.
        crate::snip::begin_with(app.clone(), false, "hub");
    } else if parse(&record_key).map(|s| &s == shortcut).unwrap_or(false) {
        crate::recording::toggle(app.clone());
    } else if !pause_key.is_empty() && parse(&pause_key).map(|s| &s == shortcut).unwrap_or(false) {
        crate::recording::toggle_pause(app);
    } else if !mark_key.is_empty() && parse(&mark_key).map(|s| &s == shortcut).unwrap_or(false) {
        crate::recording::mark_now(app);
    } else if !unmark_key.is_empty() && parse(&unmark_key).map(|s| &s == shortcut).unwrap_or(false) {
        crate::marks::undo(app, true);
    } else if !recmic_key.is_empty() && parse(&recmic_key).map(|s| &s == shortcut).unwrap_or(false) {
        crate::recording::toggle_rec_mic(app);
    } else if is(&last_open) {
        crate::last_saved::open(app);
    } else if is(&last_delete) {
        crate::last_saved::delete_or_put_back(app);
    } else if is(&card_hide) {
        crate::save_card::hide(app);
    } else if crate::audio_guard::is_mic_hotkey(app, shortcut) {
        crate::audio_guard::toggle_mic(app);
    } else if crate::audio_guard::keys::handle(app, shortcut) {
        // App volume, next output / microphone: handled on its own thread.
    } else if crate::frames::is_hotkey(shortcut) {
        crate::frames::on_hotkey(app);
    } else {
        crate::snip::on_hotkey(app, shortcut);
    }
}

/// Builds the gallery-facing metadata for a freshly written clip.
///
/// This used to be duplicated in `commands::save_instant_replay` and
/// `hotkeys::trigger_save` (~20 identical lines each), so adding a field meant
/// editing two places and risking drift. Both paths now share this.
pub fn clip_from_write(
    write: &ClipWriteResult,
    game: Option<String>,
) -> crate::media::library::ClipMetadata {
    crate::media::library::ClipMetadata {
        id: format!(
            "{}-{}",
            write.file_name,
            chrono::Utc::now().timestamp_millis()
        ),
        path: write.path.clone(),
        file_name: write.file_name.clone(),
        title: crate::media::library::pretty_title(&write.file_name),
        duration_seconds: write.duration_seconds,
        size_bytes: write.size_bytes,
        created_unix_ms: chrono::Utc::now().timestamp_millis(),
        width: write.width,
        height: write.height,
        fps: write.fps,
        has_audio: write.has_audio,
        game,
        // Decoded lazily by the gallery: a synchronous MP4 seek + decode right
        // after the save hotkey is a mid-match stutter.
        thumbnail: None,
        favorite: false,
        tags: Vec::new(),
        folder: None,
        markers: write.marks.clone(),
        writing: false,
        sound_badge: write.sound_badge.clone(),
        sound_note: write.sound_badge.as_ref().and(write.warning.clone()),
    }
}

/// Emits the save event and (optionally) raises the deck.
///
/// Shared by the hotkey, tray and UI paths so every save produces exactly one
/// `EVT_CLIP_SAVED`. `raise_deck` is decided by the caller: raising the window
/// while a game owns the foreground would minimise an exclusive-fullscreen
/// game, so those paths pass `false` and use a native toast instead.
///
/// Returns the metadata that was emitted, so the caller can hand the same
/// object back to the webview instead of rebuilding it.
pub fn publish_saved_clip(
    app: &AppHandle,
    write: &ClipWriteResult,
    game: Option<String>,
    triggered_by: &str,
    open_trimmer: bool,
    raise_deck: bool,
) -> crate::media::library::ClipMetadata {
    publish_saved_clip_len(app, write, game, triggered_by, open_trimmer, raise_deck, None)
}

/// `publish_saved_clip` with the length the key asked for ("the last 30 s"),
/// so the saved card can say which length it saved.
pub fn publish_saved_clip_len(
    app: &AppHandle,
    write: &ClipWriteResult,
    game: Option<String>,
    triggered_by: &str,
    open_trimmer: bool,
    raise_deck: bool,
    length: Option<String>,
) -> crate::media::library::ClipMetadata {
    let clip = clip_from_write(write, game);
    // "Warn about black or silent clips": both / only in Lastshot / off.
    let mode = app
        .try_state::<crate::commands::AppState>()
        .map(|s| s.settings.read().clip_warn.clone())
        .unwrap_or_else(|| "both".into());
    let warning = if mode == "off" { None } else { write.warning.clone() };
    // What the clip's check said about its sound stays with the clip, so its
    // card says "No mic" later too, not only in this toast.
    if let Some(badge) = write.sound_badge.clone() {
        if let Some(state) = app.try_state::<crate::commands::AppState>() {
            let note = crate::clipmeta::SoundNote { badge, text: write.warning.clone().unwrap_or_default() };
            if let Err(e) = state.clip_meta.lock().set_sound(&write.path, Some(note)) {
                log::warn!("[lastshot] the sound note of {} was not kept: {e}", write.file_name);
            }
        }
    }
    // Moments marked in the live replay go on the clip (a recording's were
    // stored when it stopped); the card says how many it has.
    let mut mark_count = 0;
    if let Some(state) = app.try_state::<crate::commands::AppState>() {
        let mut meta = state.clip_meta.lock();
        if !write.marks.is_empty() {
            if let Err(e) = meta.set_markers(&write.path, write.marks.clone()) {
                log::warn!("[lastshot] the marks of {} were not kept: {e}", write.file_name);
            }
        }
        // The parts from before a restart each keep their own marks.
        for e in &write.earlier {
            if !e.marks.is_empty() {
                let _ = meta.set_markers(&e.path, e.marks.clone());
            }
        }
        mark_count = meta.get(&write.path).markers.len();
    }
    // Every window's live library shows it at once (no wait for the watch).
    crate::library_feed::saved(&clip);
    // The session page of the game gets the clip (off: Settings > Notes).
    {
        let c = clip.clone();
        let by = triggered_by.to_string();
        std::thread::spawn(move || crate::notes::on_clip_saved(&c, &by));
    }
    // A Save across a restart of the video stream (another encoder, codec,
    // size, or a settings restart) is one clip per stream (B-04): the parts
    // from before are listed too, and the user is told why there are two.
    if !write.earlier.is_empty() {
        for e in &write.earlier {
            crate::library_feed::saved(&clip_from_write(e, clip.game.clone()));
        }
        let names: Vec<&str> = write.earlier.iter().map(|e| e.file_name.as_str()).collect();
        crate::recording::notice(
            app,
            if triggered_by == "recording" {
                format!(
                    "The recording went on in a new file (the screen or the encoder changed, or a limit was reached): {} and {}.",
                    names.join(", "),
                    write.file_name
                )
            } else {
                format!(
                    "The replay restarted during this stretch (the screen, the encoder or a setting changed), so it is saved as {} clips: {} and {}.",
                    names.len() + 1,
                    names.join(", "),
                    write.file_name
                )
            },
            "info",
        );
    }
    // Every save is confirmed where the user is looking: the chime (by the
    // engine, never by a WebView whose sound may be locked) and the save
    // card over the screen they are on, games included. Saves made with
    // Lastshot's own Save button are said by its toast; an export says
    // itself in its window, and with a card when the user went elsewhere.
    let card_for = triggered_by != "ui";
    let (kind, mut title, mut detail) = crate::save_card::saved_words(
        triggered_by,
        length.as_deref(),
        write.duration_seconds,
        clip.game.as_deref(),
        &write.file_name,
        warning.as_deref(),
    );
    if mark_count > 0 {
        detail = format!("{detail} \u{b7} {mark_count} {}", if mark_count == 1 { "mark" } else { "marks" });
    }
    let event = match triggered_by {
        "recording" => crate::save_card::Event::Recording,
        "autosave" => crate::save_card::Event::Autosave,
        "editor" => crate::save_card::Event::Export,
        _ => crate::save_card::Event::Clip,
    };
    if event == crate::save_card::Event::Export && kind == crate::save_card::Kind::Ok {
        title = format!("Exported \u{b7} {}", crate::save_card::length_words(write.duration_seconds));
        detail = write.file_name.clone();
    }
    // The card, the hold for "Saved while you played", or (card off) the
    // Windows notification: one rule for every save, in save_card.
    let told = crate::save_card::saved(app, event, kind, &title, &detail, Some(write.path.as_str()), clip.game.as_deref(), card_for);
    let _ = app.emit(
        crate::commands::EVT_CLIP_SAVED,
        crate::commands::ClipSavedPayload {
            clip: clip.clone(),
            flush_ms: write.flush_ms,
            triggered_by: triggered_by.to_string(),
            length,
            open_trimmer,
            warning: warning.clone(),
            chimed: told.chimed,
        },
    );
    // A clip that came out black or silent is said at once, also mid-game
    // (a Windows notification never takes the focus); the deck shows it too
    // when it is the window in front.
    // Only a real failure (black, frozen, no sound track) is worth a Windows
    // notification; "no sound heard" is information and stays in Lastshot.
    let failure = write.warning_failure || warning.as_deref().is_some_and(crate::media::selfcheck::is_failure);
    if let Some(w) = warning.as_deref().filter(|_| mode == "both" && failure) {
        let deck_in_front = app
            .get_webview_window("main")
            .is_some_and(|win| win.is_focused().unwrap_or(false));
        if !deck_in_front {
            let title = if w.starts_with("The picture") {
                "Clip saved, but it has a problem"
            } else if triggered_by == "recording" {
                "Recording saved, check the sound"
            } else {
                "Clip saved, check the sound"
            };
            crate::toast::show(app, title, w);
        }
    }
    if raise_deck {
        crate::startup::show_main(app);
    }
    // The size limit and the free space, checked off this thread.
    let mut keep = vec![write.path.clone()];
    keep.extend(write.earlier.iter().map(|e| e.path.clone()));
    crate::storage_watch::after_save(app, std::path::Path::new(&write.path), write.size_bytes, keep);
    clip
}

/// A save from a key, the tray or the hub did not go through: said where
/// the user is looking (sound, card, notification) and in the window.
pub fn save_failed(app: &AppHandle, why: &str) {
    crate::save_card::failed(app, "Not saved", why);
    let _ = app.emit(EVT_ERROR, why.to_string());
}

/// The deck itself or the desktop has focus (lower-case exe name).
pub fn is_own_or_desktop(exe: &str) -> bool {
    exe.starts_with("lastshot") || exe.starts_with("explorer")
}

/// Fire-and-forget flush. Never blocks the hook thread.
pub fn trigger_save(app: AppHandle) {
    trigger_save_len(app, None, 0, None, 0)
}

/// Extra save key number `i` (index into `save_keys`): its own length.
pub fn trigger_save_key(app: AppHandle, i: usize) {
    // Checked against the settings now: a tray item can outlive its key (cleared in Settings).
    let Some(k) = app.try_state::<AppState>().and_then(|s| s.settings.read().save_keys.get(i).cloned()).filter(|k| !k.key.is_empty()) else {
        crate::toast::show(&app, "Nothing saved", "That save length was removed in Settings › Shortcuts. Use Save replay, or set the length again.");
        let _ = app.emit(EVT_ERROR, "That save length was removed in Settings › Shortcuts. Use Save replay, or set the length again.".to_string());
        return;
    };
    trigger_save_len(app, k.max_seconds(), k.after, Some(k.words()), 1 << i);
}

/// One Save of `max_seconds` (None = all of the replay). `after` > 0 waits
/// that many seconds first (the clip then ends after the press). `words`
/// names the length on the saved card. `slot` (a bit per key) stops a second
/// press of a waiting key from queueing another save.
fn trigger_save_len(app: AppHandle, max_seconds: Option<f32>, after: u32, words: Option<String>, slot: u8) {
    use std::sync::atomic::{AtomicU8, Ordering};
    static WAITING: AtomicU8 = AtomicU8::new(0);
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };

        let engine = Arc::clone(&state.engine);
        // A replay that is down after a failed restart still holds its
        // history: that is saved (the moment is never lost).
        if !engine.is_running() && !engine.holds_history() {
            let toggle = state.settings.read().hotkey_toggle.clone();
            let how = if toggle.trim().is_empty() {
                "Turn on Instant replay on Home or in the tray first.".to_string()
            } else {
                format!("Turn on Instant replay first (Home, the tray or {toggle}).")
            };
            save_failed(&app, &format!("Instant replay is off, so there is nothing to save. {how}"));
            return;
        }

        // "Save after": the press starts a wait, the file is written when it
        // ends. The notice is the count the user sees; a second press of the
        // same key meanwhile is the same request.
        if after > 0 {
            if WAITING.fetch_or(slot, Ordering::AcqRel) & slot != 0 {
                crate::recording::notice(&app, "Already waiting to save that clip.", "info");
                crate::save_card::info(&app, "Already waiting", "That clip is saved when its wait ends.");
                return;
            }
            let started = std::time::Instant::now();
            PENDING.lock().unwrap_or_else(|e| e.into_inner()).push(Pending { slot, seconds: max_seconds.map(|m| m - after as f32), started, words: words.clone() });
            crate::recording::notice(&app, format!("Saving {} in {after} s.", words.as_deref().unwrap_or("the clip")), "info");
            crate::save_card::info(&app, &format!("Saving in {after} s"), words.as_deref().unwrap_or("the clip"));
            let end = started + std::time::Duration::from_secs(after as u64);
            let mut cut_short = false;
            while std::time::Instant::now() < end {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                // `save_pending_now` took this request (the replay is being
                // turned off, or Lastshot is closing): it is saved already.
                if !PENDING.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|p| p.slot == slot) {
                    cut_short = true;
                    break;
                }
            }
            PENDING.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| p.slot != slot);
            WAITING.fetch_and(!slot, Ordering::AcqRel);
            if cut_short {
                return;
            }
        }

        let open_trimmer = state.settings.read().open_trimmer_after_save;

        // Per-game organisation (same rule as the UI save path).
        let game_folder = crate::commands::prepare_save(&state, None);

        // The foreground is sampled inside the same blocking task so a hung
        // foreground window cannot stall the async runtime. The privacy check
        // runs there too: never flush desktop footage from a hotkey.
        // `flush_to_disk` takes the engine's flush lock itself, so every entry
        // point (deck, hotkey, tray, auto-save) is serialised.
        let privacy_enabled = state.settings.read().privacy_pause_when_unfocused;
        let result = tauri::async_runtime::spawn_blocking(move || {
            let focused = crate::foreground::get_foreground_game();
            let focused_err = focused.clone();
            if privacy_enabled {
                // Pause only on a *positive* deck/desktop detection; when the
                // query fails (elevated game) we keep recording and saving.
                let gated = focused
                    .as_ref()
                    .map(|g| {
                        let e = g.exe.to_ascii_lowercase();
                        is_own_or_desktop(&e)
                    })
                    .unwrap_or(false);
                if gated {
                    return Err((
                        crate::media::recorder::RecorderError::Other(
                            "Pause outside games is on: nothing is recorded because no game is in front. Put a game in front to turn the replay back on."
                                .into(),
                        ),
                        focused_err,
                    ));
                }
            }
            engine
                .flush_to_disk(max_seconds)
                .map(|w| (w, focused))
                .map_err(|e| (e, focused_err))
        })
        .await;

        match result {
            Ok(Ok((write, focused))) => {
                // Never steal focus from a fullscreen game. Raising the deck
                // mid-match minimises/pauses exclusive-fullscreen games, which
                // is exactly what the user reported. Only raise Lastshot when
                // the foreground is *explicitly* known to be our own window or
                // the desktop; when a game has focus — or the query fails and
                // we cannot tell (conservative default) — confirm the save
                // with a native Windows toast instead, because toasts do not
                // steal focus.
                let focused_exe = focused
                    .map(|g| g.exe.to_ascii_lowercase())
                    .unwrap_or_default();
                let safe_to_raise = is_own_or_desktop(&focused_exe);
                let raise_deck = open_trimmer && safe_to_raise;

                // The save card says it (and stays out of the next clip); with
                // the card off the Windows notification does (save_card::notify).
                publish_saved_clip_len(
                    &app,
                    &write,
                    game_folder,
                    "hotkey",
                    raise_deck,
                    raise_deck,
                    words.clone(),
                );
            }
            // A second press while the first Save ran: that save has it.
            Ok(Err((e @ crate::media::recorder::RecorderError::SameMoment(_), _))) => {
                crate::recording::notice(&app, e.to_string(), "info");
                crate::save_card::info(&app, "Already saved", &e.to_string());
            }
            Ok(Err((e, _))) => {
                save_failed(&app, &e.to_string());
            }
            Err(e) => {
                save_failed(&app, &format!("The save stopped unexpectedly ({e}). Press the key again: the replay still holds it."));
            }
        }
    });
}

pub fn trigger_toggle(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        if state.engine.recording_status().is_some() {
            match crate::recording::stop(&app).await {
                Err(e) if e == crate::recording::STOP_IN_PROGRESS => {}
                Err(e) => {
                    let _ = app.emit(EVT_ERROR, e);
                }
                Ok(_) => {}
            }
        }
        let engine = Arc::clone(&state.engine);
        let cfg = state.settings.read().to_recorder_config();
        let app2 = app.clone();
        // Off by the user stays off; on is kept on. "On" is what every
        // surface shows (replay_status): a replay that recovers, or that the
        // supervisor is about to start again, is on, and the key turns it off.
        // stats() takes the ring lock: read it on the blocking thread, not here.
        let stats = tauri::async_runtime::spawn_blocking(move || {
            let on = engine.stats().replay.switch_on;
            crate::guard::want_replay(!on);
            if on {
                crate::hotkeys::save_pending_now(&app2);
                engine.stop();
            } else if let Err(e) = engine.start(cfg) {
                // The user asked for it on: it stays wanted, so the
                // supervisor keeps trying, and the reason is said (it used to
                // turn the retry off for good, hotkeys.rs:539).
                return Err(crate::errors::reword(&e.to_string(), |e| {
                    // CW-174: the reason may arrive without its full stop.
                    let e = e.trim_end();
                    let stop = if e.ends_with(['.', '!', '?']) { "" } else { "." };
                    format!("Instant replay could not start: {e}{stop} Lastshot keeps trying.")
                }));
            }
            Ok(engine.stats())
        })
        .await;

        match stats {
            Ok(Ok(s)) => {
                let _ = app.emit(crate::commands::EVT_BUFFER_STATE, s);
            }
            Ok(Err(e)) => {
                let _ = app.emit(EVT_ERROR, e);
            }
            Err(e) => {
                let _ = app.emit(EVT_ERROR, format!("toggle failed: {e}"));
            }
        }
    });
}

/// Registers the extra save keys with the shortcut guard (start-up).
pub fn init_save_keys(app: &AppHandle) {
    let Some(st) = app.try_state::<AppState>() else { return };
    let keys = st.settings.read().save_keys.clone();
    for (i, k) in keys.iter().enumerate() {
        if !k.key.is_empty() {
            if let Err(e) = crate::hotkey_guard::set(app, &format!("save-{}", i + 1), &k.key) {
                log::warn!("[hotkeys] save key {}: {e}", k.key);
            }
        }
    }
}

/// Sets extra save key number `index` (0 or 1): its keys ("" = none), how
/// much of the replay it saves (`seconds`, 0 = all) and how long it keeps
/// recording after the press (`after`, 0 = save at once). Returns the list.
#[tauri::command]
pub fn set_save_key(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    index: usize,
    key: String,
    seconds: u32,
    after: u32,
) -> Result<Vec<crate::settings::SaveKey>, String> {
    if index >= crate::settings::MAX_SAVE_KEYS {
        return Err("There are two extra save keys".into());
    }
    let key = key.trim().to_string();
    let id = format!("save-{}", index + 1);
    let (seconds, after) = (seconds.min(3600), after.min(120));
    let old = state.settings.read().save_keys.get(index).cloned().unwrap_or_default();
    if !key.is_empty() && key != old.key {
        validate(&key)?;
        if let Some(other) = used_by(&app, &key, &id) {
            return Err(format!("'{key}' is already the shortcut for {other}"));
        }
    }
    if key != old.key {
        if let Err(e) = crate::hotkey_guard::set(&app, &id, &key) {
            log::warn!("[hotkeys] save key {key}: {e}");
        }
    }
    let mut s = state.settings.write();
    while s.save_keys.len() <= index {
        s.save_keys.push(Default::default());
    }
    s.save_keys[index] = crate::settings::SaveKey { key, seconds, after };
    // Trailing empty rows are dropped (the file stays tidy).
    while s.save_keys.last().is_some_and(|k| k.key.is_empty() && k.seconds == 0 && k.after == 0) {
        s.save_keys.pop();
    }
    s.save()?;
    // Emitted after the lock is let go: listeners (the tray) read the settings.
    let snapshot = s.clone();
    drop(s);
    let _ = app.emit(crate::commands::EVT_SETTINGS, &snapshot);
    Ok(snapshot.save_keys.clone())
}

/// The Print Screen key on its own may be a shortcut (it types nothing, so
/// the modifier rule that protects typing does not apply to it).
fn is_bare_print_screen(accelerator: &str) -> bool {
    matches!(accelerator.trim().to_ascii_lowercase().as_str(), "printscreen" | "print" | "prtsc" | "prtscn")
}

/// What Settings > Screenshots needs to know about the Print Screen key.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintScreenState {
    /// Windows' own option "Use the Print screen key to open screen capture"
    /// is on (Windows then opens its Snipping Tool on the key, beside or
    /// before Lastshot). None when it could not be read.
    pub windows_takes_it: Option<bool>,
}

/// Reads (never writes) Windows' Print screen option. The value is missing
/// on a PC where nobody ever changed it: Windows 11 22H2 and later then
/// takes the key; older Windows does not.
#[tauri::command]
pub fn print_screen_state() -> PrintScreenState {
    PrintScreenState { windows_takes_it: windows_takes_print_screen() }
}

#[cfg(windows)]
fn windows_takes_print_screen() -> Option<bool> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (k, v) = (w(r"Control Panel\Keyboard"), w("PrintScreenKeyForSnippingEnabled"));
    let mut data = 0u32;
    let mut size = 4u32;
    let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), PCWSTR(v.as_ptr()), RRF_RT_REG_DWORD, None, Some(&mut data as *mut u32 as *mut _), Some(&mut size)) };
    if r.is_ok() {
        return Some(data != 0);
    }
    // No value: the Windows default (on from Windows 11 build 22621).
    let build = windows_build();
    build.map(|b| b >= 22621)
}

#[cfg(windows)]
pub(crate) fn windows_build() -> Option<u32> {
    use windows::Win32::System::SystemInformation::OSVERSIONINFOW;
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OSVERSIONINFOW) -> i32;
    }
    let mut info = OSVERSIONINFOW { dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32, ..Default::default() };
    (unsafe { RtlGetVersion(&mut info) } == 0).then_some(info.dwBuildNumber)
}

#[cfg(not(windows))]
fn windows_takes_print_screen() -> Option<bool> {
    None
}

/// Opens Windows' own page for the option (Settings > Accessibility > Keyboard).
/// Lastshot never changes the Windows setting itself.
#[tauri::command]
pub fn open_windows_print_screen_settings(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url("ms-settings:easeofaccess-keyboard", None::<&str>).map_err(|e| e.to_string())
}

#[cfg(test)]
mod save_key_tests {
    use super::*;
    use crate::settings::{length_words, SaveKey};

    #[test]
    fn windows_reserved_combos_are_refused() {
        for k in ["Win+G", "Super+Shift+S", "Win+D", "Win+L", "Ctrl+Shift+Esc", "Alt+Tab", "Alt+F4", "Ctrl+Alt+Delete"] {
            let e = validate(k).err().unwrap_or_default();
            assert!(e.contains("Windows uses"), "{k}: {e}");
        }
        assert!(validate("Alt+Shift+S").is_ok());
    }

    #[test]
    fn print_screen_alone_is_allowed_but_other_bare_keys_are_not() {
        assert!(validate_for("snip-area", "PrintScreen").is_ok());
        assert!(validate_for("save", "PrintScreen").is_err());
        assert!(validate("PrintScreen").is_err());
        assert!(validate("Ctrl+PrintScreen").is_ok());
        assert!(validate("F9").is_err());
    }

    #[test]
    fn save_key_lengths_and_words() {
        let k = SaveKey { key: "Alt+Shift+C".into(), seconds: 30, after: 0 };
        assert_eq!(k.max_seconds(), Some(30.0));
        assert_eq!(k.words(), "the last 30 s");
        assert_eq!(length_words(120, 10), "the last 2 min and the next 10 s");
        let all = SaveKey { key: "x".into(), seconds: 0, after: 0 };
        assert_eq!(all.max_seconds(), None);
        assert_eq!(all.words(), "the whole replay");
        // A save-after key asks for its length plus the wait.
        assert_eq!(SaveKey { key: String::new(), seconds: 30, after: 10 }.max_seconds(), Some(40.0));
    }

}

/// A "save after" request that is waiting for its seconds to pass.
struct Pending {
    slot: u8,
    /// The length asked for before the wait (None = the whole replay).
    seconds: Option<f32>,
    started: std::time::Instant,
    words: Option<String>,
}

static PENDING: std::sync::Mutex<Vec<Pending>> = std::sync::Mutex::new(Vec::new());

/// Saves every "save after" request that is still waiting, now, with what the
/// replay holds, and says so. Called before the replay stops and before
/// Lastshot quits, so a wait is never lost silently (the file is shorter
/// after the press than asked, and the card says it was cut short).
pub fn save_pending_now(app: &AppHandle) {
    let taken: Vec<Pending> = std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()));
    if taken.is_empty() {
        return;
    }
    let Some(state) = app.try_state::<AppState>() else { return };
    for p in taken {
        let waited = p.started.elapsed().as_secs_f32();
        let ask = p.seconds.map(|s| s + waited);
        let words = p.words.clone().unwrap_or_else(|| "the clip".into());
        let game = crate::commands::prepare_save(&state, None);
        match state.engine.flush_to_disk(ask) {
            Ok(w) => {
                publish_saved_clip_len(app, &w, game, "hotkey", false, false, Some(format!("{words}, cut short after {waited:.0} s")));
                crate::toast::show_info(app, "Clip saved early", &format!("{words}: the replay was turning off, so the wait ended after {waited:.0} s."));
            }
            Err(e) => crate::save_card::failed(app, "Clip not saved", &format!("{words}: {e}")),
        }
    }
}
