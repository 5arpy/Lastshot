//! The one table of Lastshot's Windows-wide keys: id, name and the keys now.
//!
//! Every check that asks "is this combination taken?" reads it (`used_by`,
//! the Settings clash checks, the capture bar's free-key test, the cleaning
//! of extra save keys), so a new key is one line in `Settings::key_table`.
//! The test at the bottom fails when a key the shortcut guard registers is
//! missing here.

use crate::settings::Settings;

/// One key: the id the shortcut guard knows it by, its name for clash
/// messages, and the combination ("" = none).
#[derive(Debug, Clone, PartialEq, Eq)]
#[derive(serde::Serialize)]
pub struct Entry {
    pub id: &'static str,
    pub name: &'static str,
    pub accel: String,
}

/// The ids the shortcut guard registers (see `hotkey_guard::set`), apart from
/// "snip-*" and "save-N" which come from lists.
pub const REGISTERED: [&str; 18] = [
    "save", "toggle", "snip", "record", "pause", "mark", "unmark", "recmic", "lastopen", "lastdelete", "cardhide", "mic", "vol-up", "vol-down", "vol-mute", "out-next", "in-next", "frames",
];

fn snip_id(action: &str) -> &'static str {
    match action {
        "area" => "snip-area",
        "draw" => "snip-draw",
        "text" => "snip-text",
        "colour" => "snip-colour",
        "last" => "snip-last",
        "window" => "snip-window",
        "rec" => "snip-rec",
        "live" => "snip-live",
        "bars" => "snip-bars",
        "delay" => "snip-delay",
        _ => "snip-hub",
    }
}

fn save_id(i: usize) -> &'static str {
    match i {
        0 => "save-1",
        1 => "save-2",
        _ => "save-n",
    }
}

fn e(id: &'static str, name: &'static str, accel: &str) -> Entry {
    Entry { id, name, accel: accel.to_string() }
}

impl Settings {
    /// Every Windows-wide key now, set or not. The click-through key of
    /// pinned pictures is held by the frames module and added by `with_frames`.
    pub fn key_table(&self) -> Vec<Entry> {
        let g = &self.audio_guard;
        let mut t = vec![
            e("save", crate::actions::name("save"), &self.hotkey_save),
            e("toggle", crate::actions::name("toggle"), &self.hotkey_toggle),
            e("snip", crate::actions::name("hub"), &self.hotkey_snip),
            e("record", crate::actions::label("record"), &self.hotkey_record),
            e("pause", crate::actions::label("pause"), &self.hotkey_pause),
            e("mark", crate::actions::label("mark"), &self.hotkey_mark),
            e("unmark", crate::actions::label("unmark"), &self.hotkey_unmark),
            e("recmic", crate::actions::label("recmic"), &self.hotkey_rec_mic),
            e("lastopen", crate::actions::label("lastopen"), &self.hotkey_last_open),
            e("lastdelete", crate::actions::label("lastdelete"), &self.hotkey_last_delete),
            e("cardhide", crate::actions::label("cardhide"), &self.hotkey_card_hide),
            e("mic", "Mute microphone", &g.mic_mute_hotkey),
        ];
        for (id, name, accel) in crate::audio_guard::keys::set_keys(g) {
            t.push(Entry { id, name, accel });
        }
        for (i, k) in self.save_keys.iter().enumerate() {
            t.push(e(save_id(i), "Save replay (extra key)", &k.key));
        }
        for (action, name, accel) in self.snip_keys.all() {
            t.push(Entry { id: snip_id(action), name, accel });
        }
        t
    }

    /// `key_table` plus the pinned pictures' click-through key.
    pub fn with_frames(&self) -> Vec<Entry> {
        self.with_frames_key(&crate::frames::frame_get_hotkey())
    }

    /// Same, with the frames key already read (callers holding the settings lock read it first).
    pub fn with_frames_key(&self, frames_key: &str) -> Vec<Entry> {
        let mut t = self.key_table();
        t.push(e("frames", "Pinned pictures click-through", frames_key));
        t
    }

    /// The combinations in use (lowercase, trimmed), leaving out the ids in `skip`.
    pub fn taken_keys(&self, skip: &[&str]) -> Vec<String> {
        self.key_table()
            .into_iter()
            .filter(|k| !skip.contains(&k.id))
            .map(|k| k.accel.trim().to_ascii_lowercase())
            .filter(|a| !a.is_empty())
            .collect()
    }
}

/// The key table for the Settings pages: every Windows-wide key (id, name, combination), so the page
/// says the same as the checks in the backend.
#[tauri::command]
pub fn key_table(state: tauri::State<'_, crate::commands::AppState>) -> Vec<Entry> {
    let frames_key = crate::frames::frame_get_hotkey();
    let t = state.settings.read().with_frames_key(&frames_key);
    t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_registered_key_is_in_the_table() {
        let mut s = Settings::default();
        s.audio_guard.vol_up_hotkey = "Ctrl+Alt+1".into();
        s.audio_guard.vol_down_hotkey = "Ctrl+Alt+2".into();
        s.audio_guard.vol_mute_hotkey = "Ctrl+Alt+3".into();
        s.audio_guard.out_next_hotkey = "Ctrl+Alt+4".into();
        s.audio_guard.in_next_hotkey = "Ctrl+Alt+5".into();
        s.audio_guard.mic_mute_hotkey = "Ctrl+Alt+6".into();
        let ids: Vec<&str> = s.key_table().iter().map(|k| k.id).collect();
        for id in REGISTERED {
            if id == "frames" {
                continue;
            }
            assert!(ids.contains(&id), "{id} is registered by the shortcut guard but not in the key table");
        }
        // The shortcut guard has words for each of them.
        let generic = crate::hotkey_guard::message("zzz", "X");
        for id in REGISTERED {
            if id != "toggle" {
                assert_ne!(crate::hotkey_guard::message(id, "X"), generic, "{id} has no words in hotkey_guard::message");
            }
        }
    }

    #[test]
    fn taken_keys_skip_and_normalise() {
        let mut s = Settings::default();
        s.hotkey_save = " Alt+C ".into();
        let all = s.taken_keys(&[]);
        assert!(all.contains(&"alt+c".to_string()));
        assert!(!s.taken_keys(&["save"]).contains(&"alt+c".to_string()));
        assert!(all.iter().all(|a| !a.is_empty()));
    }
}
