//! Command-line flags, for Stream Deck, AutoHotkey, desktop shortcuts and
//! scripts: `Lastshot.exe --save-replay`. Lastshot runs once; a second start
//! hands its flags to the running app and quits, so a flag acts in under a
//! frame without opening anything. Settings › General lists them.

use tauri::AppHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    SaveReplay,
    ToggleReplay,
    Screenshot,
    Record,
    Pause,
    Mark,
    Show,
}

/// Every flag with what it does, in the order Settings lists them.
pub const FLAGS: [(&str, Option<Action>, &str); 8] = [
    ("--save-replay", Some(Action::SaveReplay), "Save replay"),
    ("--replay", Some(Action::ToggleReplay), "Turn instant replay on or off"),
    ("--screenshot", Some(Action::Screenshot), "Take a screenshot of an area"),
    ("--record", Some(Action::Record), "Start or stop a screen recording"),
    ("--pause", Some(Action::Pause), "Pause or resume the recording"),
    ("--mark", Some(Action::Mark), "Mark a moment in the recording"),
    ("--show", Some(Action::Show), "Open the Lastshot window"),
    ("--tray", None, "Start in the tray, without the window"),
];

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Parsed {
    pub actions: Vec<Action>,
    pub tray: bool,
}

impl Parsed {
    /// Started for a flag that acts (a screenshot from a Stream Deck key):
    /// no window unless `--show` asked for it.
    pub fn quiet_start(&self) -> bool {
        self.tray || (!self.actions.is_empty() && !self.actions.contains(&Action::Show))
    }
}

/// Reads the flags (`--flag` or `/flag`, any case), skipping the exe itself.
/// Unknown words are left alone (a clip to open, Windows' own flags).
pub fn parse(args: &[String]) -> Parsed {
    let mut p = Parsed::default();
    for a in args.iter().skip(1) {
        let l = a.trim().to_ascii_lowercase();
        let l = l.strip_prefix('/').map(|r| format!("--{r}")).unwrap_or(l);
        let Some((_, act, _)) = FLAGS.iter().find(|(f, _, _)| *f == l) else { continue };
        match act {
            Some(x) if !p.actions.contains(x) => p.actions.push(*x),
            Some(_) => {}
            None => p.tray = true,
        }
    }
    p
}

/// This process's own flags.
pub fn own() -> Parsed {
    parse(&std::env::args().collect::<Vec<_>>())
}

pub fn run(app: &AppHandle, a: Action) {
    log::info!("[cli] {a:?}");
    match a {
        Action::SaveReplay => crate::hotkeys::trigger_save(app.clone()),
        Action::ToggleReplay => crate::hotkeys::trigger_toggle(app.clone()),
        Action::Screenshot => crate::snip::begin(app.clone()),
        Action::Record => crate::recording::toggle(app.clone()),
        Action::Pause => crate::recording::toggle_pause(app),
        Action::Mark => crate::recording::mark_now(app),
        Action::Show => crate::startup::show_main(app),
    }
}

#[derive(serde::Serialize)]
pub struct FlagInfo {
    pub flag: &'static str,
    pub what: &'static str,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInfo {
    pub exe: String,
    pub flags: Vec<FlagInfo>,
}

/// For Settings: the exe to call and its flags.
#[tauri::command]
pub fn cli_info() -> CliInfo {
    CliInfo {
        exe: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
        flags: FLAGS.iter().map(|(flag, _, what)| FlagInfo { flag, what }).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("Lastshot.exe").chain(list.iter().copied()).map(String::from).collect()
    }

    #[test]
    fn flags_in_any_case_and_slash_form_once_each() {
        let p = parse(&args(&["--SAVE-REPLAY", "/screenshot", "--save-replay", "clip.mp4", "--autostart"]));
        assert_eq!(p.actions, vec![Action::SaveReplay, Action::Screenshot]);
        assert!(!p.tray);
        assert!(p.quiet_start(), "a flag that acts starts without the window");
    }

    #[test]
    fn show_and_tray() {
        assert!(!parse(&args(&["--record", "--show"])).quiet_start());
        assert!(parse(&args(&["--tray"])).quiet_start());
        assert!(!parse(&args(&[])).quiet_start(), "a plain start opens the window");
        assert!(parse(&args(&["Lastshot.exe"])).actions.is_empty(), "the exe path is skipped");
    }

    #[test]
    fn every_flag_is_listed_once() {
        let mut seen = std::collections::HashSet::new();
        for (f, _, what) in FLAGS {
            assert!(f.starts_with("--") && !what.is_empty());
            assert!(seen.insert(f), "{f} twice");
        }
    }
}
