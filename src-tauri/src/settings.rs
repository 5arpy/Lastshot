//! User settings. St        if self.taken_keys(&["snip-area"]).contains(&a) {red as a single JSON file next to the executable's
//! app-data folder. No cloud, no account, no telemetry - Lastshot never opens
//! an outbound socket.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::foreground;
use crate::media::recorder::{default_output_dir, Codec, RecorderConfig};

/// One per-game capture preset (ShadowPlay style). Applying a profile copies
/// its capture values into the global settings; the buffer window applies to
/// the running engine immediately, fps/bitrate/codec on the next engine start.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureProfile {
    /// Stable slug, e.g. "competitivo".
    pub id: String,
    pub name: String,
    pub buffer_seconds: u32,
    pub target_fps: u32,
    pub bitrate_kbps: u32,
    pub codec: Codec,
}

/// Maps a foreground executable to a profile. Keys on the exe name so the
/// match is exact and cheap (no fuzzy matching on window titles).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMapEntry {
    pub profile_id: String,
    /// Lowercase executable name, e.g. "cs2.exe".
    pub exe_name: String,
}

/// An extra replay save key with its own length (Settings > Shortcuts).
/// "Save replay" (`hotkey_save`) stays the first key and saves the whole
/// replay; up to two more can save a shorter stretch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveKey {
    /// The keys ("" = none).
    pub key: String,
    /// How much of the replay it saves, in seconds; 0 = all of it.
    pub seconds: u32,
    /// Seconds to keep recording after the press before the file is written
    /// (the clip then ends that long after the press); 0 = save at once.
    pub after: u32,
}

static LOAD_NOTES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// How many extra save keys there are.
pub const MAX_SAVE_KEYS: usize = 2;

impl SaveKey {
    /// The replay seconds this key asks the engine for (None = all of it).
    /// A "save after" key asks for its length plus the wait, because the
    /// engine counts back from the moment the file is written.
    pub fn max_seconds(&self) -> Option<f32> {
        (self.seconds > 0).then(|| (self.seconds + self.after) as f32)
    }
    /// What the saved card says: "the last 30 s", "the last 30 s and the next 10 s", "the whole replay".
    pub fn words(&self) -> String {
        length_words(self.seconds, self.after)
    }
}

/// "the last 30 s", "the last 2 min", "the whole replay", plus "and the next 10 s".
pub fn length_words(seconds: u32, after: u32) -> String {
    let fmt = |s: u32| if s >= 60 && s % 60 == 0 { format!("{} min", s / 60) } else { format!("{s} s") };
    let head = if seconds == 0 { "the whole replay".to_string() } else { format!("the last {}", fmt(seconds)) };
    if after > 0 { format!("{head} and the next {}", fmt(after)) } else { head }
}

/// The screenshot hotkeys besides the capture hub's ("" = none).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SnipKeys {
    /// Snip an area: the snip, straight away, without the hub.
    pub area: String,
    /// Draw on screen, without the snip first.
    pub draw: String,
    /// Text extractor: drag a box, its text is copied.
    pub text: String,
    /// Colour picker: click anywhere, its colour is copied.
    pub colour: String,
    /// The last snipped area again, copied and saved at once.
    pub last: String,
    /// The window in front, copied and saved at once.
    pub window: String,
    /// Record an area: the snip opens on Record.
    pub rec: String,
    /// The hub: the snip opens with the hub over it.
    pub hub: String,
    /// Pin live: drag a box, it is mirrored live in a frame (none by default).
    pub live: String,
    /// Collapse or expand the floating bars (the recording bar): a tiny button and back. Works over a game, takes no focus.
    pub bars: String,
    /// A screenshot after a countdown (Settings › Screenshots: the seconds); the key again cancels it.
    pub delay: String,
}

impl SnipKeys {
    pub fn get(&self, action: &str) -> Option<&String> {
        match action {
            "area" => Some(&self.area),
            "draw" => Some(&self.draw),
            "text" => Some(&self.text),
            "colour" => Some(&self.colour),
            "last" => Some(&self.last),
            "window" => Some(&self.window),
            "rec" => Some(&self.rec),
            "hub" => Some(&self.hub),
            "live" => Some(&self.live),
            "bars" => Some(&self.bars),
            "delay" => Some(&self.delay),
            _ => None,
        }
    }
    pub fn get_mut(&mut self, action: &str) -> Option<&mut String> {
        match action {
            "area" => Some(&mut self.area),
            "draw" => Some(&mut self.draw),
            "text" => Some(&mut self.text),
            "colour" => Some(&mut self.colour),
            "last" => Some(&mut self.last),
            "window" => Some(&mut self.window),
            "rec" => Some(&mut self.rec),
            "hub" => Some(&mut self.hub),
            "live" => Some(&mut self.live),
            "bars" => Some(&mut self.bars),
            "delay" => Some(&mut self.delay),
            _ => None,
        }
    }
    /// (action, what it does, keys) for every action.
    pub fn all(&self) -> [(&'static str, &'static str, String); 11] {
        [
            ("area", crate::actions::label("area"), self.area.clone()),
            ("draw", crate::actions::label("draw"), self.draw.clone()),
            ("text", crate::actions::label("text"), self.text.clone()),
            ("colour", crate::actions::label("colour"), self.colour.clone()),
            ("last", crate::actions::label("last"), self.last.clone()),
            ("window", crate::actions::label("window"), self.window.clone()),
            ("rec", crate::actions::label("rec"), self.rec.clone()),
            ("hub", crate::actions::label("hub"), self.hub.clone()),
            ("live", crate::actions::label("live"), self.live.clone()),
            ("bars", crate::actions::label("bars"), self.bars.clone()),
            ("delay", crate::actions::label("delay"), self.delay.clone()),
        ]
    }
}

impl Default for SnipKeys {
    fn default() -> Self {
        // Snip an area has its own key from the start (the capture hub's
        // key opens the hub); the others are set in Settings.
        // The bars key: Ctrl+Alt+B, or Alt+Shift+B where AltGr+B types a character (CAP-051, like the hub key).
        let bars = if crate::hotkeys::altgr_types(0x42) { "Alt+Shift+B" } else { "Ctrl+Alt+B" };
        SnipKeys { area: "Alt+Shift+S".into(), draw: String::new(), text: String::new(), colour: String::new(), last: String::new(), window: String::new(), rec: String::new(), hub: String::new(), live: String::new(), bars: bars.into(), delay: String::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// A missing field takes its default: an older or hand-edited file keeps
// everything else instead of being thrown away whole.
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub buffer_seconds: u32,
    pub target_fps: u32,
    pub bitrate_kbps: u32,
    pub codec: Codec,
    pub monitor_index: u32,
    /// Full screen (the monitor above) or one window / app.
    #[serde(default)]
    pub capture_source: crate::media::CaptureSource,
    /// Whose sound "PC sound" records: everything, one app, or all but one.
    #[serde(default)]
    pub app_audio: crate::media::procaudio::AppAudio,
    /// Show the mouse pointer in recordings and replays.
    #[serde(default = "default_true")]
    pub capture_cursor: bool,
    /// Full-screen capture method (hidden; Automatic is right for nearly
    /// everyone).
    #[serde(default)]
    pub display_method: crate::media::recorder::DisplayMethod,
    pub capture_system_audio: bool,
    pub capture_microphone: bool,
    pub output_dir: String,
    pub hotkey_save: String,
    pub hotkey_toggle: String,
    pub open_trimmer_after_save: bool,
    pub minimize_to_tray: bool,
    /// Closing to the tray hides the window instead of closing it: it
    /// reopens at once but keeps its ~150-250 MB (APP-MODEL 4, Stage 1).
    pub keep_window_warm: bool,
    /// What a double-click on a video or picture does in the viewers and
    /// pop-outs: "none" (default), "fullscreen", "playpause" or "zoom" (fit / 100 %).
    pub media_double_click: String,
    /// The modules the user added (first run, Home): "replay", "snip",
    /// "clips"... None until the first run picked (APP-MODEL 2.2, B5).
    pub modules: Option<Vec<String>>,
    /// The heavy modules ("editor", "studio") that load with Lastshot. Off
    /// by default: they load when first asked for and stay until quit.
    pub start_modules: Option<Vec<String>>,
    /// Version of the start-modules rule this file went through. Version 1
    /// carried the first-run picks over as "start with Lastshot", which the
    /// user never chose (2026-11-20); version 2 starts everyone light once.
    #[serde(default)]
    pub start_modules_rule: u8,
    /// Version of the "new modules are added once" rule: 1 = Notes (2026-12-02) was added to
    /// the Home of everyone who had picked modules before it existed; removing it later sticks.
    #[serde(default)]
    pub modules_rule: u8,
    pub autostart_buffer: bool,
    pub play_save_sound: bool,
    /// Our Windows notifications make Windows' ding (off by default: silent).
    #[serde(default)]
    pub notify_sound: bool,
    /// Lastshot tells you about what went fine ("Clip saved", something put back). Off: only problems and
    /// warnings show as Windows notifications (Settings > App > Notifications).
    #[serde(default = "default_true")]
    pub notify_info: bool,
    /// Our bars, frames and overlays are drawn into screenshots and recordings (off by default: they are left out).
    #[serde(default)]
    pub show_ui_in_captures: bool,
    /// A black or silent clip is said "both" (in Lastshot and as a Windows
    /// notification), "app" (in Lastshot only) or "off".
    #[serde(default = "default_clip_warn")]
    pub clip_warn: String,
    /// The live hub over the desktop closes itself after this many idle minutes (0 = never).
    #[serde(default = "default_idle_hub")]
    pub idle_hub_minutes: u32,
    /// Resource guard: warns near 90% of RAM / video memory / drive and
    /// saves and stops a recording near 98% (see guard.rs).
    pub resource_guard: bool,
    /// What the guard does when the PC runs short: "protect" (default: it
    /// also turns the replay down in steps, frame rate, then bitrate, then a
    /// pause, and undoes each when the load drops) or "warn" (only says so).
    #[serde(default = "default_guard_mode")]
    pub resource_guard_mode: String,
    /// Most memory the instant replay may use, in MB; 0 = automatic (a
    /// quarter of the RAM). Lastshot keeps a floor of free memory either way.
    #[serde(default)]
    pub replay_ram_limit_mb: u32,
    /// Sound bit rate of recordings and the replay in kbit/s (96, 128, 160 or 192).
    #[serde(default = "default_audio_kbps")]
    pub audio_kbps: u32,
    /// One sound channel instead of two (smaller files, voice).
    #[serde(default)]
    pub audio_mono: bool,
    /// The guard's steps were explained once. A settings file from before
    /// they existed reads false, so the first run after the update says what
    /// Protect does and where to change it (HR-50); a new install starts at true.
    #[serde(default)]
    pub guard_steps_explained: bool,
    /// Keep the control deck pinned above full-screen games.
    #[serde(default)]
    pub always_on_top: bool,
    /// Per-game capture profiles. Seeded with three stock presets on first run.
    #[serde(default)]
    pub profiles: Vec<CaptureProfile>,
    /// Foreground exe → profile mapping (auto-switch).
    #[serde(default)]
    pub profile_map: Vec<ProfileMapEntry>,
    /// When true, the mapped profile follows the game that has focus.
    #[serde(default)]
    pub auto_switch_profiles: bool,
    /// Launch Lastshot hidden to tray at Windows sign-in.
    #[serde(default)]
    pub launch_at_startup: bool,
    /// Delete clips older than N days at launch (0 = keep everything).
    #[serde(default)]
    pub auto_cleanup_days: u32,
    /// Keep the save location under this many GB: at launch the oldest
    /// unstarred clips go to the Recycle Bin (0 = no limit).
    #[serde(default)]
    pub cleanup_max_gb: f32,
    /// Save clips into per-game subfolders and tag them with the game.
    #[serde(default = "default_true")]
    pub organize_by_game: bool,
    /// When a game that was played closes, save what was played of it (up to
    /// the replay's length) automatically.
    #[serde(default)]
    pub autosave_on_game_exit: bool,
    /// The save card (a small card in a corner of a screen, left out of
    /// captures): "auto" (on the game's own screen, over windowed and
    /// borderless full-screen games too; exclusive full screen: a free other
    /// screen, else the chime and a "While you played" summary; "always" is
    /// its old name), "elsewhere" (never over a full-screen game: another
    /// free screen, else the chime and the summary) or "off".
    #[serde(default = "default_save_card")]
    pub save_card: String,
    /// The save card's size: "small", "normal" or "large".
    #[serde(default = "default_save_card_size")]
    pub save_card_size: String,
    /// A mark lands this many seconds before the press (people react late).
    #[serde(default = "default_marks_preroll")]
    pub marks_preroll: f32,
    /// Also save a replay clip when a mark is made (off: a mark only marks).
    #[serde(default)]
    pub marks_save_clip: bool,
    /// A short sound when a mark is made (off by default).
    #[serde(default)]
    pub marks_chime: bool,
    /// Seconds the save card stays (1-10; a problem stays longer).
    #[serde(default = "default_save_card_seconds")]
    pub save_card_seconds: f32,
    /// Where the save card goes: "bottom-right" (default, the user's ask of
    /// 2026-12-02), "bottom-left", "bottom-middle", "top-left", "top-middle"
    /// or "top-right".
    #[serde(default = "default_save_card_corner")]
    pub save_card_corner: String,
    /// How strong the save card is at full show, percent (30-100; 80: a bit
    /// see-through).
    #[serde(default = "default_save_card_opacity")]
    pub save_card_opacity: u32,
    /// The kinds of notice whose card is off: "clip", "recording",
    /// "screenshot", "mark" (none by default). A file still gets its
    /// Windows notification; a failure always shows.
    #[serde(default)]
    pub save_card_off: Vec<String>,
    /// Games the card never shows over (their name or exe): the sound and the
    /// "Saved while you played" summary only.
    #[serde(default)]
    pub save_card_never_games: Vec<String>,
    /// The save card's update rule this file went through: 1 = a file from
    /// before, to be told what is new; 3 = the same, and its corner moved
    /// from the old default (top right) to the new one (bottom right), so
    /// the news names it with a "Keep top right" button; 2 = said once in
    /// Lastshot's window. A new install starts at 2; a file from before
    /// reads 0.
    #[serde(default)]
    pub save_card_rule: u8,
    /// Where the replay keeps its history: "auto" (memory for the usual
    /// lengths, disk for a length memory can't hold), "memory" or "disk".
    #[serde(default = "default_replay_store")]
    pub replay_store: String,
    /// Game Mode: favours the game when the machine is busy. Caps capture at
    /// 1080p/60, lowers the encoder quality-vs-speed bias and keeps background
    /// UI work quiet. Enabled by default so existing users get the fix after
    /// an update without touching settings.
    #[serde(default = "default_true")]
    pub performance_mode: bool,
    /// Privacy mode: when no game has the foreground focus, the buffer stops
    /// accumulating (and is cleared), so clips can never contain desktop
    /// content — only gameplay.
    #[serde(default)]
    pub privacy_pause_when_unfocused: bool,
    /// Discord status ("Clipping Roblox") while Lastshot is in use. Talks only
    /// to the Discord app on this PC (src/discord.rs).
    #[serde(default = "default_true")]
    pub discord_presence: bool,
    /// Name the game in the Discord status.
    #[serde(default = "default_true")]
    pub discord_show_game: bool,
    /// Exes (lower case, e.g. "mygame.exe") the user marked as games: the
    /// Discord status treats them like well-known games, in front or behind.
    #[serde(default)]
    pub discord_games: Vec<String>,
    /// Exes the user marked as not a game (a full-screen app taken for one).
    #[serde(default)]
    pub discord_not_games: Vec<String>,
    /// Exes Lastshot learned as games by how they played (the cursor kept hidden
    /// in play); found from then on like the user's own games.
    #[serde(default)]
    pub discord_learned: Vec<String>,
    /// The learning rule's version the list was made with (old lists are cleared).
    #[serde(default)]
    pub discord_learned_v: u32,
    /// A "Get Lastshot" button on the Discord status.
    #[serde(default = "default_true")]
    pub discord_show_button: bool,
    /// Also show a status while nothing is being captured (the idle opt-in,
    /// default off; an old profile keeps its value; T30).
    #[serde(default)]
    pub discord_show_idle: bool,
    /// Also show Lastshot's own card when the game shows its own (a second
    /// card, seen in the full profile; default off; T31, `game_detect::card_policy`).
    #[serde(default)]
    pub discord_second_card: bool,
    /// Per game (T67, T76, U6, U7): Lastshot on its card (Automatic / Always /
    /// Never), its own line, its own name.
    /// Cleaned by `GameCard::clean_all` (exe lower case, ".exe", at most 64).
    #[serde(default)]
    pub discord_game_cards: Vec<GameCard>,
    /// The card says "Away" after this many minutes without keyboard, mouse
    /// or controller input (T69, U6); 0 = off (the default). Never while recording.
    #[serde(default)]
    pub discord_away_minutes: u32,
    /// What the card does while the user is away: Hide (nothing, the default)
    /// or Away (the second line says Away). Keep and Automatic count as Hide here.
    #[serde(default = "default_away_mode")]
    pub discord_away_mode: AwayMode,
    /// The away rule's version: 0 = a profile from before it was on by default
    /// (migrated once: 10 minutes and Hide, or the minutes the user set, with Away).
    #[serde(default)]
    pub discord_away_v: u32,
    /// Lastshot's notifications wait while Discord streams the screen (Go
    /// Live) and show as one when it ends (T71, U6). Default on.
    #[serde(default = "default_true")]
    pub discord_hide_toasts_streaming: bool,
    /// System (game) audio volume in the mix, 0-100. Applies live.
    #[serde(default = "default_100")]
    pub game_volume: u32,
    /// Microphone volume in the mix, 0-100. Applies live.
    #[serde(default = "default_100")]
    pub mic_volume: u32,
    /// Specific microphone device ID, or None to use system default.
    #[serde(default)]
    pub mic_device_id: Option<String>,
    /// Several microphones at once (ids; "default" = Windows' default). Empty
    /// = the one `mic_device_id` (old profiles). Applies live.
    #[serde(default)]
    pub mic_device_ids: Vec<String>,
    /// Lastshot's own sound (the viewer, previews) goes into clips too. Off
    /// by default. Applies live.
    #[serde(default)]
    pub record_own_sound: bool,
    /// "Separate tracks in clips": after the mix (track 1, what every player
    /// plays), each kind of sound heard gets its own track: the game, voice
    /// chat, other apps, the mic. On by default (it costs only the tracks
    /// that had sound). Applies live.
    #[serde(default = "default_true")]
    pub separate_tracks: bool,
    /// "Keep the tracks when sharing": off (the default), a shared clip carries the mix
    /// only (smaller, what Discord plays); on, every track goes with it.
    #[serde(default)]
    pub share_tracks: bool,
    /// "Clean up my voice": low cut, noise gate, compressor and limiter on
    /// the microphone. Applies live.
    #[serde(default)]
    pub clean_voice: bool,
    /// Adaptive capture (ECO): on battery or under memory pressure the deck
    /// shrinks the rolling buffer live and caps the fps. Invisible when off.
    #[serde(default)]
    pub adaptive_eco: bool,
    /// Battery % at or below which ECO kicks in while on battery.
    #[serde(default = "default_30")]
    pub eco_battery_threshold_pct: u32,
    /// Free physical RAM (GiB) below which ECO kicks in.
    #[serde(default = "default_4")]
    pub eco_ram_free_gbs: u32,
    /// Check GitHub for a newer signed release at startup.
    ///
    /// Default `false`: Lastshot's proposition is "no telemetry, no background
    /// network", and an unconditional startup check contradicted that. The
    /// manual button in Settings always works; this only controls the silent
    /// probe. See README "Zero Telemetry".
    #[serde(default)]
    pub check_updates_on_startup: bool,
    /// Which versions the update check tells about: "auto" (betas while you
    /// run a beta), "stable" or "beta" (both tracks).
    #[serde(default = "default_update_track")]
    pub update_track: String,
    /// "Shrink & copy" size limit in MB as Explorer counts it, 1 KB = 1024 B (Discord's free cap is 20 MiB,
    /// its developer docs). Kept as a setting so a platform change needs no app update.
    #[serde(default = "default_share_mb")]
    pub share_size_mb: f32,
    /// Discord channels a clip can be sent to straight from the Share menu
    /// (webhook links; at most 20).
    #[serde(default)]
    pub discord_channels: Vec<DiscordChannel>,
    /// Hotkey that opens the snipping overlay.
    #[serde(default = "default_snip_hotkey")]
    pub hotkey_snip: String,
    /// Also save every snip as a PNG in `<clips folder>\Screenshots`.
    #[serde(default = "default_true")]
    pub snip_save_to_folder: bool,
    /// Which screens the snip freezes: "auto" (the default: the screen a
    /// full-screen game is on, else the one under the mouse), "all" (every
    /// monitor at once), "cursor" (the one under the mouse) or
    /// "monitor:<index>".
    #[serde(default = "default_snip_scope")]
    pub snip_scope: String,
    /// Settings migrations for the capture layer that ran: 1 = the old
    /// default "all" became "auto" (one screen opens faster and leaves the
    /// other screens alone); 2 = the old default key Alt+S became Ctrl+Alt+S
    /// where AltGr+S types nothing.
    #[serde(default)]
    pub snip_rule: u8,
    /// The snip shortcut while an exclusive full-screen game is in front:
    /// "shot" (default) saves a screenshot of the game's screen at once and
    /// leaves the game alone (taking the focus would make it leave full
    /// screen: the screens go black while the display mode changes);
    /// "open" opens the capture layer anyway.
    /// No page writes it and nothing reads it yet; old files carry it, so the
    /// field stays (nothing is deleted). It has no SettingsPatch field on purpose.
    #[serde(default = "default_snip_in_fullscreen")]
    pub snip_in_fullscreen: String,
    /// What the hub shortcut opens: "hub" (default: the full hub) or "shot"
    /// (straight to picking an area). An old file may say "bar" (the quick bar
    /// is gone): it opens the hub.
    #[serde(default = "default_hub_opens")]
    pub hub_opens: String,
    /// Where the quick bar sits: its centre's x and its top's y as fractions
    /// of its screen (None: top centre).
    #[serde(default)]
    pub quick_bar_at: Option<[f32; 2]>,
    /// Keep the capture layer loaded while hidden, so the shortcut shows it
    /// at once (false: it is built on each press and freed after, which
    /// saves memory but takes a second or two).
    #[serde(default = "default_true")]
    pub snip_keep_ready: bool,
    /// Games (exe names, lower case) the user was told the hub cannot show
    /// over (exclusive full screen): said once per game.
    #[serde(default)]
    pub hub_blind_told: Vec<String>,
    /// Get ready in the background (warm.rs): load the hub, pages and lists
    /// ahead while the PC is idle, so nothing is slow the first time.
    #[serde(default = "default_true")]
    pub warm_loading: bool,
    /// Warm items switched off in Advanced ("hub", "chunks").
    #[serde(default)]
    pub warm_skip: Vec<String>,
    /// Extra folders whose videos show up in Clips too (edit, share, star),
    /// e.g. another recorder's folder. Lastshot only saves to `output_dir`,
    /// and auto-cleanup / "Delete all" never touch these.
    #[serde(default)]
    pub library_folders: Vec<String>,
    /// Starts / stops a screen recording.
    #[serde(default = "default_record_hotkey")]
    pub hotkey_record: String,
    /// Small on-screen control bar: "recording" (while recording), "always"
    /// or "off". It is never captured.
    #[serde(default = "default_control_bar")]
    pub control_bar: String,
    /// Studio layers on the recorded screen: "off", "recording" or "always".
    #[serde(default = "default_studio_layers")]
    pub studio_layers: String,
    /// "Open with Lastshot" on MP4 files in Explorer's right-click menu.
    #[serde(default)]
    pub explorer_open_with: bool,
    /// Lastshot appears in Windows' "Open with" list and Default apps (per user; nothing becomes the default by itself).
    #[serde(default = "yes")]
    pub register_file_types: bool,
    /// Files opened from outside (Explorer, Open with, a double-click): "window" (their own light window) or "tab" (a tab in the main window).
    #[serde(default = "default_open_outside")]
    pub open_outside_in: String,
    /// Files opened from outside go into the one viewer window that is already open (else each gets a window).
    #[serde(default)]
    pub reuse_viewer_window: bool,
    /// Files' "This PC" search index (off until the user turns it on).
    #[serde(default)]
    pub pc_index: PcIndexSettings,
    /// Where screenshots are saved; empty = `<save location>\Screenshots`.
    #[serde(default)]
    pub screenshot_dir: String,
    /// "png" (lossless) or "jpg" (smaller).
    #[serde(default = "default_screenshot_format")]
    pub screenshot_format: String,
    /// JPG quality 50-100.
    #[serde(default = "default_screenshot_quality")]
    pub screenshot_quality: u8,
    /// Put screenshots on the clipboard (otherwise they are only saved).
    #[serde(default = "default_true")]
    pub screenshot_copy: bool,
    /// Also put the saved file's path on the clipboard as text, next to the
    /// picture: a chat or an editor takes the picture, a terminal or a code
    /// editor takes the path (off by default).
    #[serde(default)]
    pub screenshot_copy_path: bool,
    /// File name template for screenshots ({app} {date} {clock} {stamp} {w}
    /// {h} {n}); empty = "{app} {date} {clock}".
    #[serde(default)]
    pub screenshot_name: String,
    /// What also happens to a finished screenshot: "" nothing, "pin" the
    /// picture is pinned on screen (a frame). More later (editor, folder).
    #[serde(default)]
    pub screenshot_after: String,
    /// What a capture key does when the capture is made, per key ("area", "last",
    /// "window"): "copy", "save", "pin", "markup" (opens with the pen ready) or
    /// "ask" (waits for the user's click). Empty = the key's usual behaviour.
    #[serde(default)]
    pub snip_after_area: String,
    #[serde(default)]
    pub snip_after_last: String,
    #[serde(default)]
    pub snip_after_window: String,
    /// A window capture keeps Windows' drop shadow round the window (off by default).
    #[serde(default)]
    pub snip_window_shadow: bool,
    /// Screenshots are resized as they are saved: "" (as taken), "50%", or a width in pixels ("1280w"). The ratio is kept.
    #[serde(default)]
    pub snip_resize: String,
    /// Screenshots include the mouse pointer where it was at the press
    /// (off by default, like Windows' Snipping Tool; ShareX and Greenshot
    /// offer it). Switched in the capture layer's More menu too.
    #[serde(default)]
    pub snip_pointer: bool,
    /// Seconds before a delayed screenshot (its key; the layer has 3, 5 and 10).
    #[serde(default = "default_delay_secs")]
    pub snip_delay_secs: u32,
    /// More screenshot hotkeys (Draw on screen, text, colour, last area,
    /// active window). None by default: each would take its keys from every
    /// app, so the user picks them (Settings › Screenshots).
    #[serde(default)]
    pub snip_keys: SnipKeys,
    /// Extra replay save keys, each with its own length (none by default).
    #[serde(default)]
    pub save_keys: Vec<SaveKey>,
    /// Where screen recordings are saved; empty = the save location.
    #[serde(default)]
    pub recording_dir: String,
    /// Container of screen recordings: crash-safe MP4 (default) or MKV.
    pub recording_format: crate::media::container::stream::Format,
    /// MKV recordings are converted to MP4 after they stop (the MKV is
    /// removed once the MP4 checks out).
    pub remux_mkv: bool,
    /// VBR (default), CBR or CQP.
    pub rate_control: crate::media::recorder::RateControl,
    /// CQP quality level, 1-51 (lower = better, bigger).
    pub cqp_level: u32,
    /// Seconds between key frames, 0.25-10.
    pub keyframe_seconds: f32,
    pub encoder_preset: crate::media::recorder::EncoderPreset,
    pub encoder_backend: crate::media::recorder::EncoderBackend,
    /// Pauses / resumes the screen recording.
    pub hotkey_pause: String,
    /// Optional: marks a moment while recording (none by default).
    #[serde(default)]
    pub hotkey_mark: String,
    /// Optional: takes back the last mark (none by default).
    #[serde(default)]
    pub hotkey_unmark: String,
    /// Optional: mutes the mic in the recording (none by default).
    #[serde(default)]
    pub hotkey_rec_mic: String,
    /// Optional: opens the last save (clip, recording or screenshot) in
    /// Lastshot (none by default).
    #[serde(default)]
    pub hotkey_last_open: String,
    /// Optional: the last save to the Recycle Bin; again within 10 s puts it
    /// back (none by default).
    #[serde(default)]
    pub hotkey_last_delete: String,
    /// Optional: hides the save card now (none by default).
    #[serde(default)]
    pub hotkey_card_hide: String,
    /// Seconds counted down before a recording starts (0 = off).
    pub record_countdown: u32,
    /// The recording stops and saves by itself after this many minutes (0 = no limit).
    pub record_max_minutes: f32,
    /// ...or at this file size in GB (0 = no limit).
    pub record_max_gb: f32,
    /// At those limits, go on in a new file instead of stopping.
    pub record_split: bool,
    /// The Quality choice the user made: "small", "balanced", "max" or "custom".
    pub record_quality: String,
    /// Open the recordings folder (file selected) after a recording is saved.
    pub record_open_folder: bool,
    /// File name of new recordings, with {app} {date} {time} ... tokens.
    pub record_file_name: String,
    /// "number" (add " 2", " 3") or "overwrite" (the old file goes to the Recycle Bin).
    pub record_if_exists: String,
    /// A recording stops (keeping what it has) when the drive has less free space than this.
    pub disk_reserve_mb: u32,
    /// Hides folder paths in the window (for streaming / screen sharing).
    #[serde(default)]
    pub streamer_mode: bool,
    /// What the mouse wheel does over a knob, slider or number: "volume" (only the volume, the
    /// default), "all" (every value under the pointer) or "never" (only with focus or Alt).
    #[serde(default = "default_wheel_policy")]
    pub wheel_policy: String,
    /// Audio tab: apps sent to their own output device, set again whenever
    /// the app starts.
    #[serde(default)]
    pub app_outputs: Vec<crate::audio_routing::AppOutputRule>,
    /// Old rules on a shared runtime (msedgewebview2.exe hit every app built
    /// on it): moved aside, kept.
    #[serde(default)]
    pub app_outputs_retired: Vec<crate::audio_routing::AppOutputRule>,
    /// Show the one-time "those rules were moved aside" notice.
    #[serde(default)]
    pub app_outputs_notice: bool,
    /// Lastshot's own sound: volume, mute (= its sessions in Windows' mixer)
    /// and output ("" = Windows' default). See `audio_self`.
    #[serde(default)]
    pub lastshot_sound: crate::audio_self::LastshotSound,
    /// Where each popped-out tab's window was last (logical pixels).
    /// Read once to seed `shell` from older settings; no longer written.
    #[serde(default, skip_serializing)]
    pub popout_places: Vec<WindowPlace>,
    /// The app's windows and which tabs each one holds (see `shell.rs`).
    #[serde(default)]
    pub shell: crate::shell::ShellLayout,
    /// In-app shortcut rebindings: "scope:id" -> keys ("" = no key).
    #[serde(default)]
    pub shortcuts: std::collections::BTreeMap<String, String>,
    /// UI scale of every Lastshot window (1.0 = 100 %), Ctrl+= / Ctrl+- / Ctrl+0.
    #[serde(default = "default_ui_scale")]
    pub ui_scale: f64,
    /// Tabs not looked at for this many minutes unload to free memory
    /// (0 = never). A tab with running work never unloads.
    #[serde(default)]
    pub tab_unload_minutes: u32,
    /// Audio tab → Cables (Pro). Kept as plain JSON so a build without
    /// cables keeps them untouched; the cables module reads and writes it.
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    pub cables: serde_json::Value,
    /// Audio tab → Devices: the Audio guard (off until turned on).
    #[serde(default)]
    pub audio_guard: crate::audio_guard::GuardSettings,
}

/// A popped-out tab's window size and position.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPlace {
    pub view: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn default_wheel_policy() -> String {
    "volume".into()
}

fn default_delay_secs() -> u32 {
    5
}

fn default_update_track() -> String {
    "auto".into()
}

fn default_share_mb() -> f32 {
    20.0
}

/// A Discord channel the Share menu can send to: its webhook link holds a
/// secret token, so it stays in the settings file only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscordChannel {
    pub name: String,
    pub url: String,
}

/// "Lastshot on this game's card" (T76, F35, U7): Automatic follows the
/// verdict (ours unless the game shows its own card with its own art);
/// Always sends ours even over the game's own card; Never sends nothing for
/// it, and the game still counts as the one you play (F36: no other game
/// running behind it is pulled onto the card).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CardMode {
    #[default]
    Automatic,
    Always,
    Never,
}

/// What the card does while the user is away (no input for the away minutes).
/// Per game, Automatic follows the global choice; Keep shows the game as if
/// the user were there (a game that is played by watching, a stream).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AwayMode {
    #[default]
    Automatic,
    Keep,
    Away,
    Hide,
}

impl AwayMode {
    fn is_automatic(&self) -> bool {
        *self == AwayMode::Automatic
    }
}

fn default_away_mode() -> AwayMode {
    AwayMode::Hide
}

/// One game's own card settings (T67, T76): `exe` as in the games lists; an
/// empty `line` or `name` keeps the default ("Clipping with Lastshot", the
/// game's real name).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GameCard {
    pub exe: String,
    /// Lastshot on this game's card: Automatic, Always or Never (T76).
    pub card: CardMode,
    /// Old profiles' "hide" (T67): read only, it becomes `card: never`.
    #[serde(skip_serializing)]
    pub hide: bool,
    /// Its own line under the name, instead of "Clipping with Lastshot".
    pub line: String,
    /// Its own name on the card, instead of the detected one.
    pub name: String,
    /// While the user is away: Automatic = the global choice, Keep, Away or Hide.
    #[serde(skip_serializing_if = "AwayMode::is_automatic")]
    pub away: AwayMode,
}

/// Discord draws at most 128 characters on a line; a card line keeps 2 (its
/// rule): longer is cut at a character, never in a letter.
pub const GAME_CARD_TEXT_MAX: usize = 128;

impl GameCard {
    /// One game per exe (the last wins), exe as the lists keep it, text
    /// trimmed and cut, rows that change nothing dropped, at most 64.
    pub fn clean_all(v: Vec<GameCard>) -> Vec<GameCard> {
        let cut = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(GAME_CARD_TEXT_MAX).collect::<String>();
        let mut out: Vec<GameCard> = Vec::new();
        for g in v {
            let Some(exe) = crate::game_detect::exe_list(vec![g.exe]).pop() else { continue };
            // An old "hide" is Never (T76); a mode set by the new row wins.
            let card = if g.hide && g.card == CardMode::Automatic { CardMode::Never } else { g.card };
            let g = GameCard { exe, card, hide: false, line: cut(&g.line), name: cut(&g.name), away: g.away };
            out.retain(|o| o.exe != g.exe);
            if g.card != CardMode::Automatic || !g.line.is_empty() || !g.name.is_empty() || g.away != AwayMode::Automatic {
                out.push(g);
            }
        }
        let skip = out.len().saturating_sub(64);
        out.drain(..skip);
        out
    }
}

fn default_audio_kbps() -> u32 {
    192
}

fn default_guard_mode() -> String {
    "protect".into()
}

fn default_idle_hub() -> u32 {
    2
}

fn default_clip_warn() -> String {
    "both".into()
}

fn default_snip_scope() -> String {
    "auto".into()
}

fn default_hub_opens() -> String {
    "hub".into()
}

fn default_snip_in_fullscreen() -> String {
    "shot".into()
}

/// Ctrl+Alt+S, or Alt+S where AltGr+S types a letter (`hotkeys::default_hub_key`).
fn default_snip_hotkey() -> String {
    crate::hotkeys::default_hub_key().into()
}

fn default_screenshot_format() -> String {
    "png".into()
}

fn default_screenshot_quality() -> u8 {
    90
}

/// Longest instant replay (60 min). It only costs RAM, and the ring's byte
/// cap (half the PC's memory at most) keeps a big number from eating it all.
pub const MAX_BUFFER_SECONDS: u32 = 3600;

fn default_record_hotkey() -> String {
    "Alt+R".into()
}

pub fn default_pause_hotkey() -> String {
    "Alt+Shift+R".into()
}

/// Gives today's names: `Roblox Recording 2026-11-17 20-15-03.mp4`.
pub const DEFAULT_RECORD_FILE_NAME: &str = "{app} Recording {date} {time}";

fn default_control_bar() -> String {
    "recording".into()
}

fn default_studio_layers() -> String {
    "recording".into()
}

fn default_30() -> u32 {
    30
}

fn default_4() -> u32 {
    4
}

fn default_100() -> u32 {
    100
}

impl Settings {
    /// Folders Clips scans besides the save location: the extra library
    /// folders, plus the recordings folder when it lies outside the save
    /// location (so recordings always show up in Clips).
    pub fn scan_folders(&self) -> Vec<std::path::PathBuf> {
        let mut out: Vec<std::path::PathBuf> =
            self.library_folders.iter().map(std::path::PathBuf::from).collect();
        let rec = self.recording_dir.trim();
        if !rec.is_empty() {
            let p = std::path::PathBuf::from(rec);
            let inside = p.starts_with(&self.output_dir);
            let listed = out.iter().any(|d| d.to_string_lossy().eq_ignore_ascii_case(rec));
            if !inside && !listed {
                out.push(p);
            }
        }
        out
    }

    /// Snip an area's default key never takes a key the user already gave
    /// to another hotkey (an older version suggested Alt+Shift+S for "last").
    pub fn free_area_key(&mut self) {
        let a = self.snip_keys.area.trim().to_ascii_lowercase();
        if a.is_empty() {
            return;
        }
        let k = &self.snip_keys;
        let others = [&k.draw, &k.text, &k.colour, &k.last, &k.window, &k.rec, &k.hub, &k.live, &k.bars, &self.hotkey_save, &self.hotkey_toggle, &self.hotkey_snip, &self.hotkey_record, &self.hotkey_pause, &self.hotkey_mark, &self.hotkey_unmark, &self.hotkey_rec_mic, &self.hotkey_last_open, &self.hotkey_last_delete, &self.hotkey_card_hide];
        if others.iter().any(|o| o.trim().to_ascii_lowercase() == a) {
            self.snip_keys.area.clear();
        }
    }

    /// Where screenshots are saved.
    pub fn screenshots_dir(&self) -> std::path::PathBuf {
        if self.screenshot_dir.trim().is_empty() {
            std::path::PathBuf::from(&self.output_dir).join("Screenshots")
        } else {
            std::path::PathBuf::from(self.screenshot_dir.trim())
        }
    }
}

fn default_ui_scale() -> f64 {
    1.0
}

/// Files' whole-PC search index (Lastshot Plus; the index code is in the private overlay). Off by default: it keeps a
/// list of every file name on the chosen drives in memory and in the app-data
/// folder, so only the user turns it on.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PcIndexSettings {
    pub on: bool,
    /// The drive roots (`C:\`) indexed; empty = the internal fixed drives (not USB, SD or virtual ones).
    pub drives: Vec<String>,
    /// The most memory the index may use, in MB (128, 256 or 512; it says "full" at the limit).
    pub cap_mb: u32,
}

impl Default for PcIndexSettings {
    fn default() -> Self {
        PcIndexSettings { on: false, drives: Vec::new(), cap_mb: 256 }
    }
}

fn default_true() -> bool {
    true
}

fn yes() -> bool {
    true
}
fn default_open_outside() -> String {
    "window".into()
}

fn default_save_card() -> String {
    "auto".into()
}

fn default_save_card_size() -> String {
    "normal".into()
}

fn default_marks_preroll() -> f32 {
    5.0
}

fn default_save_card_seconds() -> f32 {
    2.0
}

fn default_save_card_corner() -> String {
    "bottom-right".into()
}

fn default_save_card_opacity() -> u32 {
    80
}

fn default_replay_store() -> String {
    "auto".into()
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            buffer_seconds: 60,
            target_fps: 60,
            bitrate_kbps: 12_000,
            codec: Codec::H264,
            monitor_index: 0,
            capture_source: Default::default(),
            app_audio: Default::default(),
            capture_cursor: true,
            display_method: Default::default(),
            capture_system_audio: true,
            capture_microphone: false,
            output_dir: default_output_dir().to_string_lossy().to_string(),
            hotkey_save: "Alt+C".into(),
            hotkey_toggle: "Alt+Shift+C".into(),
            open_trimmer_after_save: true,
            minimize_to_tray: true,
            keep_window_warm: false,
            media_double_click: "none".into(),
            modules: None,
            start_modules: None,
            start_modules_rule: 0,
            modules_rule: 1,
            autostart_buffer: true,
            play_save_sound: true,
            notify_sound: false,
            notify_info: true,
            show_ui_in_captures: false,
            clip_warn: default_clip_warn(),
            idle_hub_minutes: default_idle_hub(),
            resource_guard: true,
            resource_guard_mode: default_guard_mode(),
            guard_steps_explained: true,
            replay_ram_limit_mb: 0,
            audio_kbps: 192,
            audio_mono: false,
            always_on_top: false,
            profiles: Vec::new(),
            profile_map: Vec::new(),
            auto_switch_profiles: false,
            launch_at_startup: false,
            auto_cleanup_days: 0,
            cleanup_max_gb: 0.0,
            organize_by_game: true,
            autosave_on_game_exit: false,
            save_card: default_save_card(),
            save_card_size: default_save_card_size(),
            marks_preroll: default_marks_preroll(),
            marks_save_clip: false,
            marks_chime: false,
            save_card_seconds: default_save_card_seconds(),
            save_card_corner: default_save_card_corner(),
            save_card_opacity: default_save_card_opacity(),
            save_card_off: Vec::new(),
            save_card_never_games: Vec::new(),
            save_card_rule: 2,
            replay_store: default_replay_store(),
            performance_mode: true,
            privacy_pause_when_unfocused: false,
            discord_presence: true,
            discord_show_game: true,
            discord_show_button: true,
            discord_show_idle: false,
            discord_second_card: false,
            discord_game_cards: Vec::new(),
            discord_away_minutes: 10,
            discord_away_mode: AwayMode::Hide,
            discord_away_v: 1,
            discord_hide_toasts_streaming: true,
            discord_games: Vec::new(),
            discord_not_games: Vec::new(),
            discord_learned: Vec::new(),
            discord_learned_v: 2,
            game_volume: 100,
            mic_volume: 100,
            mic_device_id: None,
            mic_device_ids: Vec::new(),
            record_own_sound: false,
            separate_tracks: true,
            share_tracks: false,
            clean_voice: false,
            adaptive_eco: false,
            eco_battery_threshold_pct: 30,
            eco_ram_free_gbs: 4,
            check_updates_on_startup: false,
            update_track: default_update_track(),
            share_size_mb: default_share_mb(),
            discord_channels: Vec::new(),
            hotkey_snip: default_snip_hotkey(),
            snip_save_to_folder: true,
            snip_scope: default_snip_scope(),
            snip_rule: 2,
            snip_in_fullscreen: default_snip_in_fullscreen(),
            hub_opens: default_hub_opens(),
            quick_bar_at: None,
            snip_keep_ready: true,
            hub_blind_told: Vec::new(),
            warm_loading: true,
            warm_skip: Vec::new(),
            library_folders: Vec::new(),
            hotkey_record: default_record_hotkey(),
            control_bar: default_control_bar(),
            studio_layers: default_studio_layers(),
            explorer_open_with: false,
            register_file_types: true,
            open_outside_in: default_open_outside(),
            reuse_viewer_window: false,
            pc_index: PcIndexSettings::default(),
            screenshot_dir: String::new(),
            screenshot_format: default_screenshot_format(),
            screenshot_quality: default_screenshot_quality(),
            screenshot_copy: true,
            screenshot_copy_path: false,
            screenshot_name: String::new(),
            screenshot_after: String::new(),
            snip_after_area: String::new(),
            snip_after_last: String::new(),
            snip_after_window: String::new(),
            snip_window_shadow: false,
            snip_resize: String::new(),
            snip_pointer: false,
            snip_delay_secs: 5,
            snip_keys: SnipKeys::default(),
            save_keys: Vec::new(),
            recording_dir: String::new(),
            recording_format: Default::default(),
            remux_mkv: true,
            rate_control: Default::default(),
            cqp_level: 23,
            keyframe_seconds: 1.0,
            encoder_preset: Default::default(),
            encoder_backend: Default::default(),
            hotkey_pause: default_pause_hotkey(),
            hotkey_mark: String::new(),
            hotkey_unmark: String::new(),
            hotkey_rec_mic: String::new(),
            hotkey_last_open: String::new(),
            hotkey_last_delete: String::new(),
            hotkey_card_hide: String::new(),
            record_countdown: 0,
            record_max_minutes: 0.0,
            record_max_gb: 0.0,
            record_split: false,
            record_quality: "balanced".into(),
            record_open_folder: false,
            record_file_name: DEFAULT_RECORD_FILE_NAME.into(),
            record_if_exists: "number".into(),
            disk_reserve_mb: 1024,
            streamer_mode: false,
            wheel_policy: "volume".into(),
            app_outputs: Vec::new(),
            app_outputs_retired: Vec::new(),
            app_outputs_notice: false,
            lastshot_sound: Default::default(),
            popout_places: Vec::new(),
            shell: crate::shell::ShellLayout::first_run(),
            shortcuts: Default::default(),
            ui_scale: default_ui_scale(),
            tab_unload_minutes: 0,
            cables: Default::default(),
            audio_guard: Default::default(),
        }
    }
}

impl Settings {
    /// Seeds the three stock profiles on first run. The "default" one mirrors
    /// whatever the user's global capture settings currently are, so applying
    /// it later is a true "back to my baseline" action.
    pub fn seed_default_profiles(&mut self) {
        // The stock presets were seeded with Spanish names once; a name the
        // user never changed reads in English now (the ids stay).
        for p in &mut self.profiles {
            match (p.id.as_str(), p.name.as_str()) {
                ("competitivo", "Competitivo") => p.name = "Competitive".into(),
                ("cine", "Cine") => p.name = "Cinematic".into(),
                _ => {}
            }
        }
        if !self.profiles.is_empty() {
            return;
        }
        self.profiles = vec![
            CaptureProfile {
                id: "default".into(),
                name: "Default".into(),
                buffer_seconds: self.buffer_seconds,
                target_fps: self.target_fps,
                bitrate_kbps: self.bitrate_kbps,
                codec: self.codec,
            },
            CaptureProfile {
                id: "competitivo".into(),
                name: "Competitive".into(),
                buffer_seconds: 30,
                target_fps: 60,
                bitrate_kbps: 12_000,
                codec: Codec::H264,
            },
            CaptureProfile {
                id: "cine".into(),
                name: "Cinematic".into(),
                buffer_seconds: 120,
                target_fps: 60,
                bitrate_kbps: 25_000,
                codec: Codec::Hevc,
            },
        ];
    }

    pub fn profile_by_id(&self, id: &str) -> Option<&CaptureProfile> {
        self.profiles.iter().find(|p| p.id == id)
    }

    /// The profile mapped to `exe` (case-insensitive match), if any.
    pub fn profile_for_exe(&self, exe: &str) -> Option<&CaptureProfile> {
        let exe = exe.to_ascii_lowercase();
        self.profile_map
            .iter()
            .find(|m| m.exe_name.to_ascii_lowercase() == exe)
            .and_then(|m| self.profile_by_id(&m.profile_id))
    }

    /// The profile that should be live right now under auto-switch: the one
    /// mapped to the game currently in the foreground, if any.
    pub fn active_profile(&self) -> Option<&CaptureProfile> {
        if !self.auto_switch_profiles {
            return None;
        }
        let game = foreground::get_foreground_game()?;
        self.profile_for_exe(&game.exe)
    }

    /// Copies a profile's capture values into the global settings.
    pub fn apply_profile_values(&mut self, profile: &CaptureProfile) {
        self.buffer_seconds = profile.buffer_seconds.clamp(5, MAX_BUFFER_SECONDS);
        self.target_fps = profile.target_fps.clamp(24, 240);
        self.bitrate_kbps = profile.bitrate_kbps.clamp(1_000, 150_000);
        self.codec = profile.codec;
    }

    /// RecorderConfig for a specific profile (used at launch when the
    /// auto-switch profile should be armed from the very first frame).
    pub fn to_profile_config(&self, profile: &CaptureProfile) -> RecorderConfig {
        let mut cfg = self.to_recorder_config();
        cfg.buffer_seconds = profile.buffer_seconds.clamp(5, MAX_BUFFER_SECONDS);
        cfg.target_fps = profile.target_fps.clamp(24, 240);
        cfg.bitrate_kbps = profile.bitrate_kbps.clamp(1_000, 150_000);
        cfg.codec = profile.codec;
        self.apply_performance_caps(&mut cfg);
        cfg
    }

    pub fn to_recorder_config(&self) -> RecorderConfig {
        let mut cfg = RecorderConfig {
            buffer_seconds: self.buffer_seconds.clamp(5, MAX_BUFFER_SECONDS),
            target_fps: self.target_fps.clamp(24, 240),
            width: 0,
            height: 0,
            max_height: 0,
            performance_mode: self.performance_mode,
            bitrate_kbps: self.bitrate_kbps.clamp(1_000, 150_000),
            codec: self.codec,
            monitor_index: self.monitor_index,
            capture_system_audio: self.capture_system_audio,
            capture_microphone: self.capture_microphone,
            game_volume: self.game_volume.clamp(0, 100),
            mic_volume: self.mic_volume.clamp(0, 100),
            mic_device_id: self.mic_device_id.clone(),
            mic_device_ids: self.mic_device_ids.clone(),
            own_sound: self.record_own_sound,
            separate_tracks: self.separate_tracks,
            share_tracks: self.share_tracks,
            output_dir: PathBuf::from(&self.output_dir),
            output_subfolder: None,
            clip_app: None,
            source: self.capture_source.clone(),
            app_audio: self.app_audio.clone(),
            capture_cursor: self.capture_cursor,
            display_method: self.display_method,
            rate_control: self.rate_control,
            cqp_level: self.cqp_level.clamp(1, 51),
            keyframe_seconds: if self.keyframe_seconds.is_finite() { self.keyframe_seconds.clamp(0.25, 10.0) } else { 1.0 },
            encoder_preset: self.encoder_preset,
            encoder_backend: self.encoder_backend,
            ram_limit_mb: self.replay_ram_limit_mb,
            replay_store: self.replay_store.clone(),
            audio_kbps: crate::media::audio::snap_aac_kbps(self.audio_kbps),
            audio_mono: self.audio_mono,
        };
        self.apply_performance_caps(&mut cfg);
        cfg
    }

    /// Game Mode keeps the recorder deliberately lightweight: the game keeps
    /// priority on the GPU/CPU and a replay is still 1080p at up to 60 fps,
    /// which is what instant-replay clips actually need. Users who want the
    /// old full-resolution behaviour can turn Game Mode off in Settings.
    fn apply_performance_caps(&self, cfg: &mut RecorderConfig) {
        if self.performance_mode {
            cfg.target_fps = cfg.target_fps.min(60);
            // 0 means "native" — only downscale monitors above 1080p.
            cfg.max_height = 1080;
            cfg.performance_mode = true;
        } else {
            cfg.max_height = 0;
            cfg.performance_mode = false;
        }
    }

    /// What the running engine was started with no longer matches these
    /// settings: frame rate, quality, codec, Light recording, monitor or sound
    /// quality changed (compared after the Light recording caps, so 144 fps
    /// picked under a 60 fps cap changes nothing). A running replay restarts
    /// with them at once and keeps what it holds, so what Home and Settings say
    /// is what the next clip gets (user, 2026-12-07: "I set 144 fps ... and I
    /// get 60 fps"). The length, the sources and the store have their own live
    /// paths and are not counted here.
    pub fn engine_changed(&self, other: &Settings) -> bool {
        let (a, b) = (self.to_recorder_config(), other.to_recorder_config());
        a.target_fps != b.target_fps
            || a.bitrate_kbps != b.bitrate_kbps
            || a.codec != b.codec
            || a.monitor_index != b.monitor_index
            || a.performance_mode != b.performance_mode
            || a.max_height != b.max_height
            || a.rate_control != b.rate_control
            || a.cqp_level != b.cqp_level
            || a.keyframe_seconds != b.keyframe_seconds
            || a.encoder_preset != b.encoder_preset
            || a.encoder_backend != b.encoder_backend
            || a.audio_kbps != b.audio_kbps
            || a.audio_mono != b.audio_mono
    }

    /// What a new screen recording is told (format, limits, disk reserve).
    pub fn record_options(&self) -> crate::media::recorder::RecordOptions {
        let finite = |v: f32| if v.is_finite() && v > 0.0 { v as f64 } else { 0.0 };
        crate::media::recorder::RecordOptions {
            format: self.recording_format,
            max_seconds: finite(self.record_max_minutes) * 60.0,
            max_bytes: (finite(self.record_max_gb) * 1e9) as u64,
            reserve_bytes: self.disk_reserve_mb as u64 * 1_000_000,
            split: self.record_split,
        }
    }

    pub fn config_path() -> PathBuf {
        crate::paths::app_file("settings.json")
    }

    /// The extra save keys after reading a file (imported, edited by hand or
    /// from an older version): at most `MAX_SAVE_KEYS`, and none that repeats
    /// another shortcut. Returns why each one was dropped, to be said.
    pub fn clean_save_keys(&mut self) -> Vec<String> {
        let mut notes = Vec::new();
        if self.save_keys.len() > MAX_SAVE_KEYS {
            notes.push(format!("Only {MAX_SAVE_KEYS} extra save keys are kept; the others in the settings file were dropped."));
            self.save_keys.truncate(MAX_SAVE_KEYS);
        }
        // The audio keys are newer than the save keys: when they meet in an old file the audio key goes.
        let mut taken: Vec<String> = self.taken_keys(&["save-1", "save-2", "save-n", "mic", "vol-up", "vol-down", "vol-mute", "out-next", "in-next"]);
        for sk in self.save_keys.iter_mut() {
            let key = sk.key.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            if taken.contains(&key) {
                notes.push(format!("The extra save key {} was already another shortcut, so it was turned off.", sk.key));
                sk.key.clear();
            } else {
                taken.push(key);
            }
        }
        {
            let g = &mut self.audio_guard;
            for f in [&mut g.mic_mute_hotkey, &mut g.vol_up_hotkey, &mut g.vol_down_hotkey, &mut g.vol_mute_hotkey, &mut g.out_next_hotkey, &mut g.in_next_hotkey] {
                if self.save_keys.iter().any(|s| !s.key.trim().is_empty() && s.key.trim().eq_ignore_ascii_case(f.trim())) {
                    notes.push(format!("The sound key {f} was already an extra save key, so it was turned off."));
                    f.clear();
                }
            }
        }
        while self.save_keys.last().is_some_and(|k| k.key.is_empty() && k.seconds == 0 && k.after == 0) {
            self.save_keys.pop();
        }
        notes
    }

    /// Why saved keys were dropped while loading (said once at start).
    pub fn take_load_notes() -> Vec<String> {
        std::mem::take(&mut *LOAD_NOTES.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn load() -> Self {
        let mut s = Self::load_file();
        // The first-run picker decides how Lastshot starts: tabs and windows
        // saved before it ran (an older version's session) don't come back.
        // Choosing nothing gives Home only; from then on the session restores.
        if s.modules.is_none() {
            s.shell = crate::shell::ShellLayout::first_run();
        }
        s.free_area_key();
        LOAD_NOTES.lock().unwrap_or_else(|e| e.into_inner()).extend(s.clean_save_keys());
        s.apply_start_modules();
        s.apply_snip_rule();
        s.apply_save_card_rule();
        s
    }

    /// The save card moved to the bottom right (the user's ask, 2026-12-02).
    /// The top right was only the old default, never a choice (no page wrote
    /// it unless picked, but every saved file carries it), so a file still on
    /// it moves once, like `apply_snip_rule`; any other corner the user
    /// picked stays. Lastshot's window says so once (`announce_once`).
    pub fn apply_save_card_rule(&mut self) {
        if self.save_card_rule < 1 {
            let moved = self.save_card_corner == "top-right";
            if moved {
                self.save_card_corner = default_save_card_corner();
            }
            self.save_card_rule = if moved { 3 } else { 1 };
        }
    }

    /// The capture layer covered every screen by default; it now covers the
    /// one it is needed on ("auto"). A file still on the old default moves
    /// once; "all" picked again later stays.
    fn apply_snip_rule(&mut self) {
        if self.snip_rule < 1 {
            if self.snip_scope == "all" {
                self.snip_scope = "auto".into();
            }
            self.snip_rule = 1;
        }
        if self.snip_rule < 2 {
            // Alt+S was the old default, not a choice: the new default now
            // (which is still Alt+S on AltGr keyboards).
            // Kept when another of the user's keys already is the new one.
            let new = default_snip_hotkey();
            let taken = self.taken_keys(&["snip"]).contains(&new.trim().to_ascii_lowercase());
            if self.hotkey_snip == "Alt+S" && !taken {
                self.hotkey_snip = new;
            }
            self.snip_rule = 2;
        }
    }

    /// Settings that survive updates: a user who had the Editor or Studio
    /// added keeps it loading at start; everyone else starts light. Heavy
    /// modules that are not set to load at start lose their restored tabs
    /// (they open again on demand).
    fn apply_start_modules(&mut self) {
        // Light by default: heavy modules start only when the user chose so
        // in Settings. Files from before rule 2 are reset to that once.
        if self.start_modules.is_none() || self.start_modules_rule < 2 {
            self.start_modules = Some(Vec::new());
            self.start_modules_rule = 2;
        }
        // New modules everyone uses are added once to an existing pick (Notes, rule 1).
        if self.modules_rule < 1 {
            if let Some(m) = self.modules.as_mut() {
                if !m.iter().any(|x| x == "notes") {
                    m.push("notes".into());
                }
            }
            self.modules_rule = 1;
        }
        let on = self.start_modules.clone().unwrap_or_default();
        if self.modules.is_some() {
            self.shell = self.shell.without_heavy_off(&on);
        }
    }

    fn load_file() -> Self {
        let path = Self::config_path();
        match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|e| {
                // Keep the unreadable file; the copy from before the last save
                // is used when it reads, else the defaults (saved over it later).
                let bad = path.with_extension("json.unreadable");
                let _ = std::fs::write(&bad, &raw);
                if let Some(s) = crate::paths::load_state(&path, |r| serde_json::from_str::<Self>(r).ok()) {
                    log::warn!("[lastshot] settings parse error ({e}); using the backup, broken file kept as {}", bad.display());
                    return s;
                }
                log::warn!("[lastshot] settings parse error ({e}); using defaults, old file kept as {}", bad.display());
                Self::default()
            }),
            Err(_) => {
                // A fresh install: start light on a PC with little memory.
                let mut s = Self::default();
                if let Ok(p) = crate::power::read_power_state() {
                    s.weak_pc_defaults(p.total_ram_bytes);
                }
                s
            }
        }
    }

    /// First-run defaults for a PC with little memory (never applied to a saved file, so a
    /// choice the user made stays): up to 8 GB, unused tabs sleep after 10 min and nothing is
    /// loaded ahead while idle; about 4 GB or less, the capture hub is built on each press
    /// instead of staying loaded (a second or two to open, about 100 MB less held).
    pub fn weak_pc_defaults(&mut self, total_ram: u64) {
        const GB: u64 = 1024 * 1024 * 1024;
        if total_ram == 0 || total_ram > 8 * GB + GB / 2 {
            return;
        }
        self.tab_unload_minutes = 10;
        self.warm_loading = false;
        if total_ram <= 4 * GB + GB / 2 {
            self.snip_keep_ready = false;
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        crate::paths::save_state(&Self::config_path(), json.as_bytes()).map_err(|e| e.to_string())
    }
}

/// Settings › App › Settings file: saves the settings as a JSON file.
#[tauri::command]
pub fn settings_export(state: tauri::State<'_, crate::commands::AppState>, path: String) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&*state.settings.read()).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())
}

/// Export with the page's own extras (the viewer and Files preferences live in the page, not in
/// the settings): they travel in the same file under "modulePrefs".
#[tauri::command]
pub fn settings_export_with(state: tauri::State<'_, crate::commands::AppState>, path: String, extra: Option<serde_json::Value>) -> Result<(), String> {
    let mut v = serde_json::to_value(&*state.settings.read()).map_err(|e| e.to_string())?;
    if let (Some(x), Some(o)) = (extra, v.as_object_mut()) {
        o.insert("modulePrefs".into(), x);
    }
    let json = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())
}

/// The page-side extras of a settings file made by `settings_export_with` (None for older files).
#[tauri::command]
pub fn settings_read_extra(path: String) -> Result<Option<serde_json::Value>, String> {
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| "That file isn't a Lastshot settings file.".to_string())?;
    Ok(v.get("modulePrefs").cloned())
}

/// Reads a settings file made by Export (or a copy of `settings.json`).
/// Only checks it: the page applies it like any change.
#[tauri::command]
pub fn settings_read_file(path: String) -> Result<Settings, String> {
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| "That file isn't a Lastshot settings file.".to_string())?;
    // A settings file is an object with at least one known setting.
    let known = serde_json::to_value(Settings::default()).map_err(|e| e.to_string())?;
    let hits = v.as_object().map(|o| o.keys().filter(|k| known.get(k.as_str()).is_some()).count()).unwrap_or(0);
    if hits == 0 {
        return Err("That file isn't a Lastshot settings file.".into());
    }
    serde_json::from_value(v).map_err(|e| format!("That settings file has a value Lastshot can't use ({e})."))
}

/// The built-in settings, for "Reset".
#[tauri::command]
pub fn settings_defaults() -> Settings {
    Settings::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// T30, T29, T31: an old settings.json keeps its idle opt-in and its lists; a file without
    /// it shows nothing without a game; an old "discordGameIcon": "exe" loads (the value is gone);
    /// the second card is off unless the file turns it on.
    #[test]
    fn old_show_idle_profile_loads() {
        let old = r#"{"discordPresence":true,"discordShowIdle":true,"discordGames":["mygame.exe"],"discordLearned":["aimingpro.exe"],"discordLearnedV":2,"discordNotGames":["blender.exe"],"discordGameIcon":"exe"}"#;
        let s: Settings = serde_json::from_str(old).expect("an old profile loads");
        assert!(s.discord_show_idle, "an old profile keeps its idle opt-in");
        assert_eq!(s.discord_games, vec!["mygame.exe".to_string()]);
        assert_eq!(s.discord_learned, vec!["aimingpro.exe".to_string()]);
        assert_eq!(s.discord_not_games, vec!["blender.exe".to_string()]);
        assert!(!s.discord_second_card);
        assert!(!serde_json::to_string(&s).unwrap().contains("GameIcon"), "the gone exe value is not written back");
        let fresh: Settings = serde_json::from_str("{}").unwrap();
        assert!(!fresh.discord_show_idle && !fresh.discord_second_card, "absent: nothing without a game, no second card");
        let on: Settings = serde_json::from_str(r#"{"discordSecondCard":true}"#).unwrap();
        assert!(on.discord_second_card);
    }

    #[test]
    fn a_small_pc_starts_light_and_a_big_one_does_not_change() {
        const GB: u64 = 1024 * 1024 * 1024;
        let mut big = Settings::default();
        big.weak_pc_defaults(16 * GB);
        assert_eq!((big.tab_unload_minutes, big.warm_loading, big.snip_keep_ready), (0, true, true));
        let mut unknown = Settings::default();
        unknown.weak_pc_defaults(0);
        assert_eq!(unknown.tab_unload_minutes, 0);
        let mut eight = Settings::default();
        eight.weak_pc_defaults(8 * GB);
        assert_eq!((eight.tab_unload_minutes, eight.warm_loading, eight.snip_keep_ready), (10, false, true));
        let mut four = Settings::default();
        four.weak_pc_defaults(4 * GB - 100_000_000);
        assert!(four.tab_unload_minutes == 10 && !four.warm_loading && !four.snip_keep_ready);
    }

    /// J5 / A20: values a Plus build saved (the This PC index, Auto-duck, Studio's layer mode) stay in the file the free build writes back, untouched.
    #[test]
    fn plus_values_survive_a_free_session() {
        let mut s = Settings::default();
        s.pc_index = PcIndexSettings { on: true, drives: vec!["D:\\".into()], cap_mb: 512 };
        s.audio_guard.duck.enabled = true;
        s.audio_guard.duck.amount_db = 18.0;
        s.studio_layers = "always".into();
        let json = serde_json::to_string(&s).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.pc_index, s.pc_index);
        assert!(back.audio_guard.duck.enabled);
        assert_eq!(back.audio_guard.duck.amount_db, 18.0);
        assert_eq!(back.studio_layers, "always");
        assert_eq!(serde_json::to_string(&back).unwrap(), json);
    }

    #[test]
    fn extras_travel_in_the_settings_file_and_come_back() {
        let dir = std::env::temp_dir().join(format!("lastshot-extra-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("s.json");
        let mut v = serde_json::to_value(Settings::default()).unwrap();
        v.as_object_mut().unwrap().insert("modulePrefs".into(), serde_json::json!({"openInPlace": false}));
        std::fs::write(&f, v.to_string()).unwrap();
        // The settings still read (the extra key is not a setting), and the extras come back.
        assert!(settings_read_file(f.display().to_string()).is_ok());
        let extra = settings_read_extra(f.display().to_string()).unwrap().unwrap();
        assert_eq!(extra["openInPlace"], false);
        // An older file has none.
        let old = dir.join("old.json");
        std::fs::write(&old, r#"{"shareSizeMb": 25}"#).unwrap();
        assert!(settings_read_extra(old.display().to_string()).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notify_info_is_on_by_default_and_an_older_file_keeps_it_on() {
        assert!(Settings::default().notify_info);
        let s: Settings = serde_json::from_str(r#"{"notifySound": true}"#).unwrap();
        assert!(s.notify_info);
    }

    #[test]
    fn snip_scope_moves_off_the_old_default_once() {
        // An older file on the old default "all": one screen from now on.
        let mut s: Settings = serde_json::from_str(r#"{"snipScope": "all"}"#).unwrap();
        s.apply_snip_rule();
        assert_eq!((s.snip_scope.as_str(), s.snip_rule), ("auto", 2));
        // "All screens" picked again later stays.
        s.snip_scope = "all".into();
        s.apply_snip_rule();
        assert_eq!(s.snip_scope, "all");
        // A chosen screen is never touched; new installs start on "auto".
        let mut c: Settings = serde_json::from_str(r#"{"snipScope": "monitor:2"}"#).unwrap();
        c.apply_snip_rule();
        assert_eq!(c.snip_scope, "monitor:2");
        assert_eq!(Settings::default().snip_scope, "auto");
        assert_eq!(Settings::default().snip_in_fullscreen, "shot");
    }

    #[test]
    fn the_save_card_moves_to_the_bottom_right_once_and_keeps_every_choice() {
        // An old file on the old default (top right, "auto"): bottom right, once.
        let mut s: Settings = serde_json::from_str(r#"{"saveCard": "auto", "saveCardCorner": "top-right", "saveCardSeconds": 4}"#).unwrap();
        assert_eq!(s.save_card_rule, 0);
        s.apply_save_card_rule();
        assert_eq!((s.save_card_corner.as_str(), s.save_card.as_str(), s.save_card_rule), ("bottom-right", "auto", 3), "moved, and the news names it");
        assert_eq!(s.save_card_seconds, 4.0, "the user's own values stay");
        assert_eq!(s.save_card_opacity, 80);
        // Top right picked again later stays.
        s.save_card_corner = "top-right".into();
        s.apply_save_card_rule();
        assert_eq!(s.save_card_corner, "top-right");
        // Any other corner and "off" are never touched.
        let mut c: Settings = serde_json::from_str(r#"{"saveCard": "off", "saveCardCorner": "top-left"}"#).unwrap();
        c.apply_save_card_rule();
        assert_eq!((c.save_card.as_str(), c.save_card_corner.as_str(), c.save_card_rule), ("off", "top-left", 1));
        // New installs start on the bottom right and are not announced to.
        let d = Settings::default();
        assert_eq!((d.save_card_corner.as_str(), d.save_card_rule), ("bottom-right", 2));
        assert!(d.hotkey_last_open.is_empty() && d.hotkey_last_delete.is_empty() && d.hotkey_card_hide.is_empty());
    }

    #[test]
    fn the_hub_key_stays_when_the_new_default_is_taken() {
        let mut s = Settings::default();
        s.snip_rule = 1;
        s.hotkey_snip = "Alt+S".into();
        s.hotkey_record = super::default_snip_hotkey();
        s.apply_snip_rule();
        assert_eq!(s.hotkey_snip, "Alt+S");
        assert_eq!(s.snip_rule, 2);
    }

    #[test]
    fn the_old_default_hub_key_moves_once_a_chosen_one_never() {
        let mut s: Settings = serde_json::from_str(r#"{"hotkeySnip": "Alt+S"}"#).unwrap();
        s.apply_snip_rule();
        assert_eq!(s.hotkey_snip, crate::hotkeys::default_hub_key());
        assert!(["Ctrl+Alt+S", "Alt+S"].contains(&s.hotkey_snip.as_str()));
        // Alt+S picked again afterwards stays.
        s.hotkey_snip = "Alt+S".into();
        s.apply_snip_rule();
        assert_eq!(s.hotkey_snip, "Alt+S");
        let mut c: Settings = serde_json::from_str(r#"{"hotkeySnip": "Ctrl+Shift+X"}"#).unwrap();
        c.apply_snip_rule();
        assert_eq!(c.hotkey_snip, "Ctrl+Shift+X");
    }

    #[test]
    fn start_modules_survive_updates() {
        // An older file (rule 1 carried the first-run picks over): reset once to light.
        let mut s: Settings = serde_json::from_str(r#"{"modules": ["replay", "editor"], "startModules": ["editor", "studio"]}"#).unwrap();
        s.shell = crate::shell::ShellLayout::default().normalized();
        s.apply_start_modules();
        assert_eq!(s.start_modules, Some(vec![]));
        // A choice made after that is never replaced.
        s.start_modules = Some(vec!["editor".to_string()]);
        s.apply_start_modules();
        assert_eq!(s.start_modules, Some(vec!["editor".to_string()]));
        // A new install starts light.
        let mut n = Settings::default();
        n.apply_start_modules();
        assert_eq!(n.start_modules, Some(vec![]));
    }

    #[test]
    fn a_settings_file_needs_known_settings() {
        let d = std::env::temp_dir().join(format!("lastshot-set-import-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let good = d.join("good.json");
        std::fs::write(&good, "\u{feff}{\"shareSizeMb\": 25}").unwrap();
        assert_eq!(settings_read_file(good.display().to_string()).unwrap().share_size_mb, 25.0);
        let other = d.join("other.json");
        std::fs::write(&other, r#"{"name": "a package.json"}"#).unwrap();
        assert!(settings_read_file(other.display().to_string()).is_err());
        let text = d.join("x.json");
        std::fs::write(&text, "hello").unwrap();
        assert!(settings_read_file(text.display().to_string()).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_partial_file_keeps_what_it_has() {
        let s: Settings = serde_json::from_str(r#"{"adaptiveEco": true, "shareSizeMb": 33}"#).unwrap();
        assert!(s.adaptive_eco);
        assert_eq!(s.share_size_mb, 33.0);
        assert_eq!(s.buffer_seconds, Settings::default().buffer_seconds);
    }

    #[test]
    fn performance_mode_caps_replay_to_1080p60() {
        let mut s = Settings::default();
        s.performance_mode = true;
        s.target_fps = 144;
        s.profiles = vec![CaptureProfile {
            id: "test".into(),
            name: "Test".into(),
            buffer_seconds: 30,
            target_fps: 120,
            bitrate_kbps: 20_000,
            codec: Codec::H264,
        }];

        let cfg = s.to_recorder_config();
        assert_eq!(cfg.target_fps, 60);
        assert_eq!(cfg.max_height, 1080);
        assert!(cfg.performance_mode);

        let profile_cfg = s.to_profile_config(&s.profiles[0]);
        assert_eq!(profile_cfg.target_fps, 60, "profiles must respect Game Mode too");
        assert_eq!(profile_cfg.max_height, 1080);
    }

    #[test]
    fn performance_mode_off_keeps_native_resolution_and_fps() {
        let mut s = Settings::default();
        s.performance_mode = false;
        s.target_fps = 144;

        let cfg = s.to_recorder_config();
        assert_eq!(cfg.target_fps, 144);
        assert_eq!(cfg.max_height, 0);
        assert!(!cfg.performance_mode);
    }

    #[test]
    fn engine_changed_counts_what_the_engine_really_runs() {
        let a = Settings { performance_mode: true, target_fps: 60, ..Settings::default() };
        // 144 under the 60 fps cap: the engine runs 60 either way, no restart.
        let capped = Settings { target_fps: 144, ..a.clone() };
        assert!(!a.engine_changed(&capped));
        // The cap off: 144 is real now, the replay restarts with it.
        let free = Settings { performance_mode: false, ..capped.clone() };
        assert!(a.engine_changed(&free));
        assert!(a.engine_changed(&Settings { bitrate_kbps: a.bitrate_kbps + 1000, ..a.clone() }));
        assert!(a.engine_changed(&Settings { monitor_index: a.monitor_index + 1, ..a.clone() }));
        // The length changes live (set_buffer_seconds), a hotkey not at all.
        assert!(!a.engine_changed(&Settings { buffer_seconds: 300, ..a.clone() }));
        assert!(!a.engine_changed(&Settings { hotkey_save: "Alt+X".into(), ..a.clone() }));
    }
}

#[cfg(test)]
mod save_key_clean_tests {
    use super::*;

    #[test]
    fn imported_save_keys_are_cleaned() {
        let mut s: Settings = serde_json::from_str(
            r#"{"hotkeySave": "Alt+C", "saveKeys": [{"key":"alt+c","seconds":30},{"key":"Alt+Shift+V","seconds":60},{"key":"Alt+Shift+B"}]}"#,
        )
        .unwrap();
        let notes = s.clean_save_keys();
        assert_eq!(s.save_keys.len(), 2);
        assert!(s.save_keys[0].key.is_empty(), "a repeat of Save replay is dropped");
        assert_eq!(s.save_keys[1].key, "Alt+Shift+V");
        assert_eq!(notes.len(), 2, "{notes:?}");
    }
}
