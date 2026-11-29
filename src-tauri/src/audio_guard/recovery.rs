//! What the Audio guard changed on the user's PC and has not yet put back.
//!
//! Strict mode mutes an app, auto-duck lowers its volume, solo mutes the
//! others, and the mic shortcut mutes the default microphone. Windows keeps
//! all of that after Lastshot is gone, so a crash, End task or a power cut
//! would leave the user's sound changed. Every such change is written to
//! `pending.json` BEFORE it is made and removed when it is undone; the next
//! start puts back what is still running and says so. Pure logic (no Windows
//! calls) so it can be tested without touching any real audio.
//!
//! The rule for every restore: never change the user's sound in a way they did
//! not ask for. Only the EXACT process is touched (pid + exe name + exe path +
//! start time), and only while it is still in the state the guard left it in
//! (still muted, volume still lowered). Anything else is left alone and said
//! once. An app that is not running any more is forgotten (its session is gone).

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// Muted by strict mode (playback and recording sessions).
    Mute,
    /// Volume lowered by auto-duck; `volume` is the original.
    Duck,
    /// Muted so another app can be heard alone.
    Solo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub pid: u32,
    pub exe: String,
    pub kind: Kind,
    #[serde(default)]
    pub volume: Option<f32>,
    #[serde(default)]
    pub at: u64,
    /// Full exe path and process start time (FILETIME): who exactly was changed.
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub started: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    #[serde(default)]
    pub entries: Vec<Entry>,
    /// Lastshot's mic shortcut (or the Audio tab) muted the default microphone.
    #[serde(default)]
    pub mic_muted: bool,
}

impl Pending {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty() && !self.mic_muted
    }
}

/// One app as it is right now (render sessions of one process).
#[derive(Debug, Clone, PartialEq)]
pub struct Live {
    pub pid: u32,
    pub exe: String,
    pub path: String,
    pub started: u64,
    pub volume: f32,
    pub muted: bool,
}

/// What the next start should do.
#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// The same process, still as the guard left it: put back.
    pub restore: Vec<Entry>,
    /// The same process, but the user changed it since: leave it, say so.
    pub changed: Vec<Entry>,
    /// Not running any more (or a different process now): nothing to do.
    pub gone: Vec<Entry>,
}

/// Is `l` the very process the entry was written for?
fn same_process(e: &Entry, l: &Live) -> bool {
    l.pid == e.pid && l.exe.eq_ignore_ascii_case(&e.exe) && l.path.eq_ignore_ascii_case(&e.path) && l.started == e.started
}

/// Matches each entry with the exact process and checks it is still as we left
/// it. There is no "same exe name" fallback: a new process of the same program
/// (another Chrome, a reused pid after a reboot) is not ours to touch.
pub fn plan(p: &Pending, live: &[Live]) -> Plan {
    let mut out = Plan::default();
    for e in &p.entries {
        let Some(l) = live.iter().find(|l| same_process(e, l)) else {
            out.gone.push(e.clone());
            continue;
        };
        let still_ours = match e.kind {
            Kind::Mute | Kind::Solo => l.muted,
            // Still lowered below the original (we only ever lowered it).
            Kind::Duck => e.volume.is_some_and(|v| v.is_finite() && l.volume + 0.005 < v),
        };
        if still_ours {
            out.restore.push(e.clone());
        } else {
            out.changed.push(e.clone());
        }
    }
    out
}

/// What to set for one entry: (volume, mute).
pub fn fix_for(e: &Entry) -> (Option<f32>, Option<bool>) {
    match e.kind {
        Kind::Duck => (Some(e.volume.filter(|v| v.is_finite()).unwrap_or(1.0).clamp(0.0, 1.0)), None),
        Kind::Mute | Kind::Solo => (None, Some(false)),
    }
}

fn short_name(e: &Entry) -> String {
    e.exe.strip_suffix(".exe").or_else(|| e.exe.strip_suffix(".EXE")).unwrap_or(&e.exe).to_string()
}

fn names(es: &[Entry]) -> String {
    let mut v: Vec<String> = Vec::new();
    for e in es {
        let n = short_name(e);
        if !v.contains(&n) {
            v.push(n);
        }
    }
    match v.len() {
        0 => String::new(),
        1 => v[0].clone(),
        2 => format!("{} and {}", v[0], v[1]),
        n => format!("{}, {} and {} more", v[0], v[1], n - 2),
    }
}

/// The one line shown after a start that found leftovers; None when there is nothing to say.
pub fn summary(done: &[Entry], changed: &[Entry]) -> Option<String> {
    match (done.is_empty(), changed.is_empty()) {
        (true, true) => None,
        (false, true) => Some(format!("Lastshot restored the sound of {} after it closed unexpectedly.", names(done))),
        (false, false) => Some(format!(
            "Lastshot restored the sound of {} after it closed unexpectedly. {} was left as you have it now.",
            names(done),
            names(changed)
        )),
        (true, false) => Some(format!("Lastshot closed unexpectedly while it had changed the sound of {}. It was left as you have it now.", names(changed))),
    }
}

/// Builds the file from what the guard holds right now. `at` of an entry that
/// was already there is kept.
pub fn collect(
    strict: &HashMap<u32, String>,
    ducked: &HashMap<u32, (String, f32)>,
    solo: &HashMap<u32, String>,
    ident: &HashMap<u32, (String, u64)>,
    mic_muted: bool,
    old: &Pending,
    now: u64,
) -> Pending {
    let who = |pid: u32| ident.get(&pid).cloned().unwrap_or_default();
    let at_of = |pid: u32, kind: Kind| old.entries.iter().find(|e| e.pid == pid && e.kind == kind).map(|e| e.at).unwrap_or(now);
    let mut entries = Vec::new();
    for (&pid, exe) in strict {
        entries.push(Entry { pid, exe: exe.clone(), kind: Kind::Mute, volume: None, at: at_of(pid, Kind::Mute), path: who(pid).0, started: who(pid).1 });
    }
    for (&pid, (exe, v)) in ducked {
        entries.push(Entry { pid, exe: exe.clone(), kind: Kind::Duck, volume: Some(*v), at: at_of(pid, Kind::Duck), path: who(pid).0, started: who(pid).1 });
    }
    for (&pid, exe) in solo {
        entries.push(Entry { pid, exe: exe.clone(), kind: Kind::Solo, volume: None, at: at_of(pid, Kind::Solo), path: who(pid).0, started: who(pid).1 });
    }
    entries.sort_by_key(|e| (e.pid, e.kind as u8));
    Pending { entries, mic_muted }
}

// -- file --

fn file(dir: &Path) -> std::path::PathBuf {
    dir.join("pending.json")
}

/// Writes (temp + flush + rename) or, when there is nothing to remember,
/// removes the file.
pub fn save(dir: &Path, p: &Pending) -> Result<(), String> {
    let path = file(dir);
    if p.is_empty() {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::paths::write_atomic(&path, &serde_json::to_vec_pretty(p).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// The file a persist writes while the leftovers of the crashed run are not
/// resolved yet: what this run holds PLUS the crashed entries. Without this the
/// first persist after start would erase the crashed run's record before it is
/// read and acted on.
pub fn with_crashed(mut now: Pending, crashed: &Pending) -> Pending {
    for c in &crashed.entries {
        if !now.entries.iter().any(|e| e.pid == c.pid && e.kind == c.kind) {
            now.entries.push(c.clone());
        }
    }
    now.mic_muted |= crashed.mic_muted;
    now
}

/// What the previous run left, read once at start. A test copy never reads it
/// (it must not undo anything of the real app). A stray temp file from a kill
/// is removed; a file that cannot be read is kept aside as `pending.bad.json`
/// and logged, never silently dropped.
pub fn load_for_start(dir: &Path, test_instance: bool) -> Pending {
    if test_instance {
        return Pending::default();
    }
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with("pending.json.") && n.ends_with(".tmp") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let Ok(bytes) = std::fs::read(file(dir)) else { return Pending::default() };
    match serde_json::from_slice(&bytes) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("[audio-guard] pending.json could not be read ({e}); kept as pending.bad.json");
            let _ = std::fs::rename(file(dir), dir.join("pending.bad.json"));
            Pending::default()
        }
    }
}

/// A missing or unreadable file is "nothing to restore" (tests; `load_for_start` at start).
pub fn load(dir: &Path) -> Pending {
    std::fs::read(file(dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(pid: u32, exe: &str, kind: Kind) -> Entry {
        Entry { pid, exe: exe.into(), kind, volume: (kind == Kind::Duck).then_some(0.8), at: 0, path: format!("C:\\apps\\{exe}"), started: 777 }
    }
    fn live(pid: u32, exe: &str, volume: f32, muted: bool) -> Live {
        Live { pid, exe: exe.into(), path: format!("C:\\apps\\{exe}"), started: 777, volume, muted }
    }
    fn tmp(n: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-recovery-{n}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }
    fn pend(es: Vec<Entry>) -> Pending {
        Pending { entries: es, mic_muted: false }
    }

    #[test]
    fn the_exact_process_still_as_we_left_it_is_restored() {
        let p = pend(vec![e(10, "game.exe", Kind::Mute), e(11, "music.exe", Kind::Duck)]);
        let r = plan(&p, &[live(10, "Game.exe", 1.0, true), live(11, "music.exe", 0.3, false)]);
        assert_eq!(r.restore.len(), 2);
        assert!(r.changed.is_empty() && r.gone.is_empty());
    }

    #[test]
    fn another_process_of_the_same_exe_is_never_touched() {
        let p = pend(vec![e(10, "chrome.exe", Kind::Mute)]);
        // Same name, other pid.
        assert_eq!(plan(&p, &[live(99, "chrome.exe", 1.0, true)]).gone.len(), 1);
        // Same pid and name but started later (pid reused after a reboot).
        let mut reused = live(10, "chrome.exe", 1.0, true);
        reused.started = 888;
        assert_eq!(plan(&p, &[reused]).gone.len(), 1);
        // Same pid but another program in another folder.
        let mut other = live(10, "chrome.exe", 1.0, true);
        other.path = "D:\\other\\chrome.exe".into();
        assert_eq!(plan(&p, &[other]).gone.len(), 1);
        assert!(plan(&p, &[live(99, "chrome.exe", 1.0, true)]).restore.is_empty());
    }

    #[test]
    fn what_the_user_changed_by_hand_is_left_alone() {
        let p = pend(vec![e(1, "a.exe", Kind::Mute), e(2, "b.exe", Kind::Solo), e(3, "c.exe", Kind::Duck), e(4, "d.exe", Kind::Duck)]);
        let r = plan(
            &p,
            &[
                live(1, "a.exe", 1.0, false), // unmuted by the user
                live(2, "b.exe", 1.0, false),
                live(3, "c.exe", 0.8, false), // volume back at the original (or above)
                live(4, "d.exe", 0.2, false), // still lowered
            ],
        );
        assert_eq!(r.changed.len(), 3);
        assert_eq!(r.restore.len(), 1);
        assert_eq!(r.restore[0].pid, 4);
        let text = summary(&r.restore, &r.changed).unwrap();
        assert!(text.contains("was left as you have it now"), "{text}");
    }

    #[test]
    fn fixes_put_the_sound_back() {
        assert_eq!(fix_for(&e(1, "a", Kind::Mute)), (None, Some(false)));
        assert_eq!(fix_for(&e(1, "a", Kind::Solo)), (None, Some(false)));
        assert_eq!(fix_for(&e(1, "a", Kind::Duck)), (Some(0.8), None));
        let mut bad = e(1, "a", Kind::Duck);
        bad.volume = Some(f32::NAN);
        assert_eq!(fix_for(&bad), (Some(1.0), None));
    }

    #[test]
    fn collect_keeps_the_first_time_and_records_who() {
        let strict: HashMap<u32, String> = [(5, "a.exe".to_string())].into();
        let ducked: HashMap<u32, (String, f32)> = [(2, ("b.exe".to_string(), 0.5))].into();
        let ident: HashMap<u32, (String, u64)> = [(5, ("C:\\x\\a.exe".to_string(), 42u64))].into();
        let mut old_e = e(5, "a.exe", Kind::Mute);
        old_e.at = 42;
        let p = collect(&strict, &ducked, &HashMap::new(), &ident, true, &pend(vec![old_e]), 100);
        assert_eq!(p.entries.len(), 2);
        assert_eq!((p.entries[0].pid, p.entries[0].at), (2, 100));
        assert_eq!((p.entries[1].at, p.entries[1].started), (42, 42));
        assert!(p.mic_muted);
    }

    #[test]
    fn a_persist_before_recovery_keeps_the_crashed_record() {
        let crashed = Pending { entries: vec![e(10, "game.exe", Kind::Mute)], mic_muted: true };
        // This run has muted something else, or nothing at all.
        let mine = Pending { entries: vec![e(20, "music.exe", Kind::Duck)], mic_muted: false };
        let w = with_crashed(mine, &crashed);
        assert_eq!(w.entries.len(), 2);
        assert!(w.mic_muted);
        let d = tmp("merge");
        save(&d, &with_crashed(Pending::default(), &crashed)).unwrap();
        assert_eq!(load(&d), crashed, "an empty run does not erase the crashed file");
        // After recovery resolves them, the file holds only what this run holds.
        save(&d, &Pending::default()).unwrap();
        assert!(!d.join("pending.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn summary_names_the_apps() {
        assert_eq!(summary(&[], &[]), None);
        assert!(summary(&[e(1, "Game.exe", Kind::Mute)], &[]).unwrap().contains("of Game after"));
        let many: Vec<Entry> = (0..5).map(|i| e(i, &format!("a{i}.exe"), Kind::Mute)).collect();
        assert!(summary(&many, &[]).unwrap().contains("and 3 more"));
    }

    #[test]
    fn file_round_trip_empty_removes() {
        let d = tmp("rt");
        assert_eq!(load(&d), Pending::default());
        let p = Pending { entries: vec![e(1, "a.exe", Kind::Duck)], mic_muted: true };
        save(&d, &p).unwrap();
        assert_eq!(load(&d), p);
        save(&d, &Pending::default()).unwrap();
        assert!(!d.join("pending.json").exists());
        save(&d, &Pending::default()).unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn start_skips_test_copies_keeps_bad_files_aside_and_cleans_temps() {
        let d = tmp("start");
        let p = Pending { entries: vec![e(1, "a.exe", Kind::Mute)], mic_muted: false };
        save(&d, &p).unwrap();
        // A test copy never reads the real file, and leaves it where it is.
        assert_eq!(load_for_start(&d, true), Pending::default());
        assert!(d.join("pending.json").exists());
        // A stray temp from a kill is removed.
        std::fs::write(d.join("pending.json.123-0.tmp"), "x").unwrap();
        assert_eq!(load_for_start(&d, false), p);
        assert!(!d.join("pending.json.123-0.tmp").exists());
        // An unreadable file is kept aside, not dropped.
        std::fs::write(d.join("pending.json"), "{cut off").unwrap();
        assert_eq!(load_for_start(&d, false), Pending::default());
        assert!(d.join("pending.bad.json").exists() && !d.join("pending.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_old_shaped_file_without_the_new_fields_still_reads() {
        let d = tmp("old");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("pending.json"), r#"{"entries":[{"pid":4,"exe":"a.exe","kind":"mute"}]}"#).unwrap();
        let p = load_for_start(&d, false);
        assert_eq!(p.entries.len(), 1);
        assert_eq!(p.entries[0].path, "");
        let _ = std::fs::remove_dir_all(&d);
    }
}
