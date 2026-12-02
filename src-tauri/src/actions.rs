//! The names of the capture actions, shared with the page: the very same
//! `src/lib/actions.json` (see `src/lib/actions.ts`), so the tray, clash
//! messages and command-line help say what Settings and Home say.

use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(serde::Deserialize)]
pub struct Names {
    pub name: String,
    pub label: String,
    #[allow(dead_code)]
    pub about: String,
}

fn all() -> &'static HashMap<String, Names> {
    static M: OnceLock<HashMap<String, Names>> = OnceLock::new();
    M.get_or_init(|| serde_json::from_str(include_str!("../../src/lib/actions.json")).unwrap_or_default())
}

/// The verb phrase ("Open the capture hub").
pub fn label(id: &str) -> &'static str {
    all().get(id).map(|n| n.label.as_str()).unwrap_or("")
}

/// The short name ("Capture hub").
pub fn name(id: &str) -> &'static str {
    all().get(id).map(|n| n.name.as_str()).unwrap_or("")
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_action_has_words() {
        for id in ["save", "toggle", "record", "pause", "mark", "unmark", "recmic", "lastopen", "lastdelete", "cardhide", "hub", "area", "draw", "text", "colour", "last", "window", "rec", "live", "bars", "delay"] {
            assert!(!super::label(id).is_empty() && !super::name(id).is_empty(), "{id}");
        }
        assert_eq!(super::label("hub"), "Open the capture hub");
    }

    #[test]
    fn the_command_line_help_uses_the_same_words() {
        let flag = |f: &str| crate::cli::FLAGS.iter().find(|x| x.0 == f).unwrap().2;
        assert_eq!(flag("--screenshot"), super::label("area"));
        assert_eq!(flag("--save-replay"), super::label("save"));
    }
}
