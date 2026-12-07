//! Per-clip user metadata (favourites + custom tags).
//!
//! Clips are plain files on disk, so this data cannot live inside them. It is
//! kept in a tiny sidecar JSON in the Lastshot app-data folder, keyed by the
//! absolute clip path, so it survives restarts and stays 100% local — no
//! cloud, no account, no telemetry. The gallery scan merges it on every
//! refresh and prunes entries whose clip has been deleted.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::media::library::ClipMetadata;

/// User metadata for one clip. Both fields are `#[serde(default)]` so older
/// sidecar files (or entries written before a field existed) stay readable.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClipMetaEntry {
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Moments marked while recording, in seconds from the start.
    #[serde(default)]
    pub markers: Vec<f32>,
    /// Sidecar v2: what a mark carries beyond its time (kind, name, colour).
    /// A separate key on purpose: `markers` stays the plain list an older
    /// build reads, which ignores this one. Only marks with something to say
    /// are here; a plain mark is just its number above.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mark_info: Vec<Mark>,
    /// Unix seconds of the first scan that found the clip's file gone while
    /// its folder was there. A clip is forgotten only when a later scan, at
    /// least `FORGET_AFTER_SECS` after that, still finds it gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_since: Option<i64>,
    /// What the clip's own check said about its sound when it was saved
    /// ("No mic" + the sentence), so the card says it later too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<SoundNote>,
}

/// One marked moment with its extras (Plus: names and colours; Free only
/// writes the time).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mark {
    pub t: f32,
    /// "mark" (the default). Later kinds: "clip", "cut", "chapter", "note".
    #[serde(default = "mark_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

fn mark_kind() -> String {
    "mark".into()
}

impl Mark {
    pub fn at(t: f32) -> Self {
        Mark { t, kind: mark_kind(), name: None, color: None }
    }
}

impl ClipMetaEntry {
    /// The clip's marks, each with its extras when it has any.
    pub fn marks(&self) -> Vec<Mark> {
        self.markers.iter().map(|&t| self.mark_info.iter().find(|m| (m.t - t).abs() < 0.001).cloned().unwrap_or_else(|| Mark::at(t))).collect()
    }
}

/// The clip's sound, as its check found it at save time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoundNote {
    pub badge: String,
    #[serde(default)]
    pub text: String,
}

impl ClipMetaEntry {
    fn sound_onto(&self, clip: &mut ClipMetadata) {
        if let Some(s) = &self.sound {
            clip.sound_badge = Some(s.badge.clone());
            clip.sound_note = (!s.text.is_empty()).then(|| s.text.clone());
        }
    }

    /// Nothing stored: such a record is only noise on disk.
    fn is_empty(&self) -> bool {
        !self.favorite && self.tags.is_empty() && self.markers.is_empty() && self.sound.is_none()
    }
}

/// How long a clip must stay missing, over at least two scans, before its
/// stars, tags and markers are dropped. A drive letter that now points at
/// another disk, or a share that shows its folder empty while it reconnects,
/// is back well inside a day.
pub const FORGET_AFTER_SECS: i64 = 24 * 60 * 60;

/// What a scan found for one stored clip that was not in its file list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// The file is there after all.
    Here,
    /// Its folder is there and the file is not.
    Gone,
    /// Its folder cannot be seen (drive unplugged, share offline): says nothing.
    FolderUnreachable,
}

/// What the user must be told about the store after it was loaded.
#[derive(Debug, Clone)]
enum Notice {
    /// The file and its backup could not be parsed; this copy was kept.
    Corrupt(PathBuf),
    /// The file could not be read (locked); changes are not saved this run.
    Locked,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreFile {
    #[serde(default)]
    entries: HashMap<String, ClipMetaEntry>,
}

/// The same file, written from a borrowed map (no clone of every entry).
#[derive(Serialize)]
struct StoreRef<'a> {
    entries: &'a HashMap<String, ClipMetaEntry>,
}

const MAX_TAGS: usize = 12;
const MAX_TAG_LEN: usize = 24;
const MAX_MARKERS: usize = 500;

/// Shared tag cleaning used by both the single- and batch-tag paths: trim,
/// drop empties, cap length, dedupe (ignoring case), cap count.
fn clean_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tags.into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .map(|t| t.chars().take(MAX_TAG_LEN).collect::<String>())
        .filter(|t| seen.insert(t.to_lowercase()))
        .take(MAX_TAGS)
        .collect()
}

pub struct ClipMetaStore {
    path: PathBuf,
    entries: HashMap<String, ClipMetaEntry>,
    /// The file exists but could not be read, so `entries` may be stale (the
    /// backup, or nothing). Nothing is written until the real file can be
    /// read again, so it is never overwritten with less.
    read_only: bool,
    /// What `entries` held when the file could not be read (the backup copy):
    /// the ancestor `recover` compares this run's changes against, so a star
    /// or tag removed in this run stays removed.
    base: HashMap<String, ClipMetaEntry>,
    notice: Option<Notice>,
}

const READ_TRIES: u32 = 3;
const RETRY_MS: u64 = 150;

/// Reads the file, trying again when another program holds it (antivirus,
/// a backup tool). `Ok(None)`: there is no file.
fn read_with_retry(path: &std::path::Path, tries: u32) -> std::io::Result<Option<String>> {
    let mut left = tries.max(1);
    loop {
        match std::fs::read_to_string(path) {
            Ok(raw) => return Ok(Some(raw)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            // Not valid UTF-8: the file is damaged, not locked.
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => return Ok(Some(String::new())),
            Err(e) => {
                left -= 1;
                if left == 0 {
                    return Err(e);
                }
                std::thread::sleep(std::time::Duration::from_millis(RETRY_MS));
            }
        }
    }
}

fn parse_store(raw: &str) -> Option<HashMap<String, ClipMetaEntry>> {
    serde_json::from_str::<StoreFile>(raw).ok().map(|f| f.entries)
}

impl ClipMetaStore {
    pub fn load() -> Self {
        Self::load_from(store_path())
    }

    fn load_from(path: PathBuf) -> Self {
        let backup = crate::paths::backup_of(&path);
        let from_backup = || std::fs::read_to_string(&backup).ok().and_then(|b| parse_store(&b));
        let mut store = Self { path: path.clone(), entries: HashMap::new(), read_only: false, base: HashMap::new(), notice: None };
        match read_with_retry(&path, READ_TRIES) {
            // No file: a new start (deleting it is how people reset).
            Ok(None) => {}
            Ok(Some(raw)) => match parse_store(&raw) {
                Some(entries) => store.entries = entries,
                None => match from_backup() {
                    Some(entries) => {
                        log::warn!("[lastshot] {} could not be read; using its backup", path.display());
                        // Keep the damaged file, then put the good backup in its place:
                        // the next save copies the main file over the `.bak`, and that
                        // must never be the damaged one.
                        if keep_unreadable(&path).is_some() {
                            let _ = std::fs::copy(&backup, &path);
                        }
                        store.entries = entries;
                    }
                    None => store.notice = keep_unreadable(&path).map(Notice::Corrupt),
                },
            },
            Err(e) => {
                // A read error is not a damaged file. Never start empty and
                // write over it: use the backup for this run, save nothing.
                log::error!("[lastshot] clip_meta.json could not be read ({e}); changes are not saved until it can be");
                store.read_only = true;
                store.entries = from_backup().unwrap_or_default();
                store.base = store.entries.clone();
                store.notice = Some(Notice::Locked);
            }
        }
        store
    }

    /// An empty store kept in `path` (tests).
    #[cfg(test)]
    pub(crate) fn at(path: PathBuf) -> Self {
        Self { path, entries: HashMap::new(), read_only: false, base: HashMap::new(), notice: None }
    }

    /// Writes the whole store atomically. `save_state` is the temp file +
    /// fsync + rename write that also keeps the `.bak` copy the loader
    /// falls back on (`write_atomic` has no backup, so it is not used here).
    fn save(&mut self) -> Result<(), String> {
        if self.read_only {
            self.recover()?;
        }
        let json = serde_json::to_string_pretty(&StoreRef { entries: &self.entries }).map_err(|e| e.to_string())?;
        crate::paths::save_state(&self.path, json.as_bytes())
            .map_err(|e| format!("Stars, tags and markers could not be saved: {e}"))
    }

    /// A read-only run looks at the file again before it saves. When it reads
    /// now, what it holds and this run's changes are merged and writing
    /// resumes; when it still does not, nothing is written.
    fn recover(&mut self) -> Result<(), String> {
        let raw = read_with_retry(&self.path, 1).map_err(|_| {
            "Stars, tags and markers were not saved: another program has their file open. They are saved once it is closed.".to_string()
        })?;
        let on_disk = match raw {
            None => HashMap::new(),
            Some(raw) => parse_store(&raw).unwrap_or_else(|| {
                // Readable but damaged: keep it before it is replaced.
                keep_unreadable(&self.path);
                HashMap::new()
            }),
        };
        let mine = std::mem::replace(&mut self.entries, on_disk);
        let base = std::mem::take(&mut self.base);
        self.merge_three_way(&base, mine);
        self.read_only = false;
        Ok(())
    }

    /// Applies this run's changes (`mine` against `base`) onto `self.entries`
    /// (what is on disk now). Only what this run changed wins: a star, tag,
    /// marker or whole entry the user removed stays removed, and what the
    /// file gained meanwhile is kept.
    fn merge_three_way(&mut self, base: &HashMap<String, ClipMetaEntry>, mine: HashMap<String, ClipMetaEntry>) {
        let low = |t: &String| t.to_lowercase();
        for (k, b) in base {
            let Some(m) = mine.get(k) else {
                // Dropped in this run (deleted clip, last star/tag removed).
                self.entries.remove(k);
                continue;
            };
            let Some(d) = self.entries.get_mut(k) else {
                self.put(k.clone(), m.clone());
                continue;
            };
            if m.favorite != b.favorite {
                d.favorite = m.favorite;
            }
            let mt: Vec<String> = m.tags.iter().map(low).collect();
            let bt: Vec<String> = b.tags.iter().map(low).collect();
            d.tags.retain(|t| !(bt.contains(&low(t)) && !mt.contains(&low(t))));
            let added: Vec<String> = m.tags.iter().filter(|t| !bt.contains(&low(t))).cloned().collect();
            d.tags = clean_tags(d.tags.iter().cloned().chain(added).collect());
            d.markers.retain(|x| !(b.markers.contains(x) && !m.markers.contains(x)));
            for x in m.markers.iter().filter(|x| !b.markers.contains(x)) {
                if !d.markers.contains(x) {
                    d.markers.push(*x);
                }
            }
            d.markers.sort_by(|a, b| a.total_cmp(b));
            d.missing_since = None;
            if d.is_empty() {
                self.entries.remove(k);
            }
        }
        for (k, v) in mine {
            if !base.contains_key(&k) {
                self.put(k, v);
            }
        }
    }

    /// True while the real file could not be read and nothing is written.
    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    /// For the paths that cannot return the error (the live feed's own
    /// bookkeeping): the error is logged, and the in-memory state stays, so
    /// the next change writes everything again.
    pub fn save_logged(&mut self) {
        if let Err(e) = self.save() {
            log::error!("[lastshot] clip metadata: {e}");
        }
    }

    pub fn get(&self, path: &str) -> ClipMetaEntry {
        self.entries.get(path).cloned().unwrap_or_default()
    }

    /// Marks a clip as favourite (or unmarks it). Persists immediately.
    pub fn set_favorite(&mut self, path: &str, favorite: bool) -> Result<ClipMetaEntry, String> {
        if !favorite && !self.entries.contains_key(path) {
            return Ok(ClipMetaEntry::default());
        }
        self.entries.entry(path.to_string()).or_default().favorite = favorite;
        self.settle_entry(path);
        self.save()?;
        Ok(self.entries.get(path).cloned().unwrap_or_default())
    }

    /// After a single-clip change: the clip is clearly there (the user just
    /// touched it), and a record left empty is dropped.
    fn settle_entry(&mut self, path: &str) {
        if let Some(e) = self.entries.get_mut(path) {
            e.missing_since = None;
            if e.is_empty() {
                self.entries.remove(path);
            }
        }
    }

    /// Replaces the tag set of a clip. Tags are trimmed, deduplicated,
    /// length-capped and limited in count, then persisted immediately.
    pub fn set_tags(&mut self, path: &str, tags: Vec<String>) -> Result<ClipMetaEntry, String> {
        let cleaned = clean_tags(tags);
        if cleaned.is_empty() && !self.entries.contains_key(path) {
            return Ok(ClipMetaEntry::default());
        }
        self.entries.entry(path.to_string()).or_default().tags = cleaned;
        self.settle_entry(path);
        self.save()?;
        Ok(self.entries.get(path).cloned().unwrap_or_default())
    }

    /// Keeps what the clip's check said about its sound (None clears it).
    pub fn set_sound(&mut self, path: &str, note: Option<SoundNote>) -> Result<(), String> {
        if note.is_none() && !self.entries.contains_key(path) {
            return Ok(());
        }
        self.entries.entry(path.to_string()).or_default().sound = note;
        self.settle_entry(path);
        self.save()
    }

    /// Stores the moments marked while recording a clip.
    pub fn set_markers(&mut self, path: &str, mut markers: Vec<f32>) -> Result<(), String> {
        markers.retain(|m| m.is_finite() && *m >= 0.0);
        markers.sort_by(|a, b| a.total_cmp(b));
        markers.truncate(MAX_MARKERS);
        if markers.is_empty() && !self.entries.contains_key(path) {
            return Ok(());
        }
        let e = self.entries.entry(path.to_string()).or_default();
        // A mark that stays keeps its kind, name and colour; one that goes takes them along.
        e.mark_info.retain(|m| markers.iter().any(|t| (m.t - t).abs() < 0.001));
        e.markers = markers;
        self.settle_entry(path);
        self.save()
    }

    /// Stars / unstars many clips with a single persist. Returns how many
    /// entries actually changed value (batch library management). An entry is
    /// created only when the value changes, and dropped when it ends empty.
    pub fn set_favorite_many(&mut self, paths: &[String], favorite: bool) -> Result<u32, String> {
        let mut changed = 0u32;
        for p in paths {
            if self.entries.get(p).is_some_and(|e| e.favorite) == favorite {
                continue;
            }
            let entry = self.entries.entry(p.clone()).or_default();
            entry.favorite = favorite;
            changed += 1;
            if entry.is_empty() {
                self.entries.remove(p);
            }
        }
        if changed > 0 {
            self.save()?;
        }
        Ok(changed)
    }

    /// Appends one tag to many clips (dedup + caps, single persist). Returns
    /// how many clips actually gained the tag.
    pub fn add_tag_many(&mut self, paths: &[String], tag: &str) -> Result<u32, String> {
        let cleaned = clean_tags(vec![tag.to_string()]);
        let Some(tag) = cleaned.into_iter().next() else {
            return Ok(0);
        };
        let lower = tag.to_lowercase();
        let mut changed = 0u32;
        for p in paths {
            if let Some(e) = self.entries.get(p) {
                if e.tags.len() >= MAX_TAGS || e.tags.iter().any(|t| t.to_lowercase() == lower) {
                    continue;
                }
            }
            self.entries.entry(p.clone()).or_default().tags.push(tag.clone());
            changed += 1;
        }
        if changed > 0 {
            self.save()?;
        }
        Ok(changed)
    }

    /// Removes one tag from many clips (single persist). Returns how many
    /// clips actually lost the tag.
    pub fn remove_tag_many(&mut self, paths: &[String], tag: &str) -> Result<u32, String> {
        let lower = tag.trim().to_lowercase();
        let mut changed = 0u32;
        for p in paths {
            if let Some(entry) = self.entries.get_mut(p) {
                let before = entry.tags.len();
                entry.tags.retain(|t| t.to_lowercase() != lower);
                if entry.tags.len() != before {
                    changed += 1;
                    if entry.is_empty() {
                        self.entries.remove(p);
                    }
                }
            }
        }
        if changed > 0 {
            self.save()?;
        }
        Ok(changed)
    }

    /// Puts `entry` under `key`. A key that already has one merges (star OR,
    /// tags union, markers union) instead of replacing it.
    fn put(&mut self, key: String, mut entry: ClipMetaEntry) {
        match self.entries.get_mut(&key) {
            None => {
                entry.missing_since = None;
                self.entries.insert(key, entry);
            }
            Some(have) => {
                have.missing_since = None;
                have.favorite |= entry.favorite;
                have.tags = clean_tags(have.tags.iter().chain(entry.tags.iter()).cloned().collect());
                for m in entry.markers {
                    if !have.markers.contains(&m) {
                        have.markers.push(m);
                    }
                }
                have.markers.sort_by(|a, b| a.total_cmp(b));
                have.markers.truncate(MAX_MARKERS);
            }
        }
    }

    /// Moves an entry to a new key (used when a clip is renamed on disk) so
    /// favourites and tags survive renames.
    pub fn migrate(&mut self, old_path: &str, new_path: &str) -> Result<(), String> {
        self.migrate_many(&[(old_path.to_string(), new_path.to_string())])
    }

    /// Moves many entries with a single persist (a batch move or rename).
    pub fn migrate_many(&mut self, pairs: &[(String, String)]) -> Result<(), String> {
        let mut any = false;
        for (from, to) in pairs {
            if from == to {
                continue;
            }
            if let Some(entry) = self.entries.remove(from) {
                self.put(to.clone(), entry);
                any = true;
            }
        }
        if any {
            self.save()?;
        }
        Ok(())
    }

    /// A folder was renamed: entries for clips inside it follow.
    pub fn migrate_prefix(&mut self, old_dir: &str, new_dir: &str) -> Result<(), String> {
        let old = format!("{}\\", old_dir.trim_end_matches(['\\', '/']));
        let new = format!("{}\\", new_dir.trim_end_matches(['\\', '/']));
        let keys: Vec<String> = self.entries.keys().filter(|k| k.to_ascii_lowercase().starts_with(&old.to_ascii_lowercase())).cloned().collect();
        if keys.is_empty() {
            return Ok(());
        }
        for k in keys {
            if let Some(e) = self.entries.remove(&k) {
                self.put(format!("{new}{}", &k[old.len()..]), e);
            }
        }
        self.save()
    }

    /// Paths with stored data that are not in `live`. The caller looks at
    /// them on disk outside the lock (`look`), then calls `settle`.
    pub fn paths_not_in(&self, live: &std::collections::HashSet<String>) -> Vec<String> {
        self.entries.keys().filter(|k| !live.contains(*k)).cloned().collect()
    }

    /// Records what a scan found for the stored clips that were not in its
    /// file list (`seen`), and the clips it did list (`live`, cleared of any
    /// earlier miss). A clip is forgotten only when it was already missing
    /// at least `FORGET_AFTER_SECS` ago and is missing again: never on the
    /// first miss. `now` is unix seconds.
    pub fn settle(&mut self, live: &std::collections::HashSet<String>, seen: &[(String, Seen)], now: i64) -> Result<(), String> {
        let mut changed = false;
        for (path, e) in self.entries.iter_mut() {
            if e.missing_since.is_some() && live.contains(path) {
                e.missing_since = None;
                changed = true;
            }
        }
        let mut forget = Vec::new();
        for (path, what) in seen {
            let Some(e) = self.entries.get_mut(path) else { continue };
            match (what, e.missing_since) {
                (Seen::Gone, None) => {
                    e.missing_since = Some(now);
                    changed = true;
                }
                (Seen::Gone, Some(since)) if now - since >= FORGET_AFTER_SECS => forget.push(path.clone()),
                // Missing again, but not yet a day: wait for a later scan.
                // A clock that went back restarts the wait.
                (Seen::Gone, Some(since)) if since > now => {
                    e.missing_since = Some(now);
                    changed = true;
                }
                (Seen::Gone, Some(_)) => {}
                (_, Some(_)) => {
                    e.missing_since = None;
                    changed = true;
                }
                (_, None) => {}
            }
        }
        for p in &forget {
            self.entries.remove(p);
        }
        if changed || !forget.is_empty() {
            self.save()?;
        }
        Ok(())
    }

    /// Puts one clip's stored star, tags and markers on it (the live feed's
    /// single-file update; no pruning).
    /// single-file update; no pruning).
    pub fn apply(&self, clip: &mut ClipMetadata) {
        match self.entries.get(&clip.path) {
            Some(e) => {
                clip.favorite = e.favorite;
                clip.tags = e.tags.clone();
                clip.markers = e.markers.clone();
                e.sound_onto(clip);
            }
            None => {
                clip.favorite = false;
                clip.tags.clear();
                clip.markers.clear();
            }
        }
    }

    /// Applies stored metadata onto a scanned clip list (matched by absolute
    /// path). Memory only: forgetting clips that are gone is `settle`, which
    /// runs after this, off the lock (`prune_after_scan`).
    pub fn merge_into(&self, clips: &mut [ClipMetadata]) {
        for clip in clips.iter_mut() {
            if let Some(e) = self.entries.get(&clip.path) {
                clip.favorite = e.favorite;
                clip.tags = e.tags.clone();
                clip.markers = e.markers.clone();
                e.sound_onto(clip);
            }
        }
    }
}

/// Looks at the stored clips a scan did not list, on disk, without any lock
/// (a stalled share only stalls this call). The folder is checked once per
/// folder.
pub fn look(candidates: Vec<String>) -> Vec<(String, Seen)> {
    let mut folder_up: HashMap<PathBuf, bool> = HashMap::new();
    candidates
        .into_iter()
        .map(|c| {
            let p = std::path::Path::new(&c);
            let seen = if p.exists() {
                Seen::Here
            } else {
                match p.parent() {
                    Some(d) if *folder_up.entry(d.to_path_buf()).or_insert_with(|| d.is_dir()) => Seen::Gone,
                    _ => Seen::FolderUnreachable,
                }
            };
            (c, seen)
        })
        .collect()
}

pub fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// After a scan: forget the clips that stayed missing (see `settle`). The
/// disk is read with no lock held; the store is locked only to record it.
/// Blocking: call it from a blocking thread.
pub fn prune_after_scan(meta: &parking_lot::Mutex<ClipMetaStore>, live: &std::collections::HashSet<String>) {
    let candidates = meta.lock().paths_not_in(live);
    let seen = look(candidates);
    if let Err(e) = meta.lock().settle(live, &seen, now_secs()) {
        log::error!("[lastshot] {e}");
    }
}


/// A save that failed after the file itself was already moved or renamed: the
/// operation stands, the user is told their stars and tags were not stored.
pub fn report(app: &tauri::AppHandle, r: Result<(), String>) {
    if let Err(e) = r {
        log::error!("[lastshot] clip metadata: {e}");
        crate::toast::show(app, "Lastshot", &format!("The file was renamed or moved, but its stars, tags and markers could not be saved. {e}"));
    }
}

fn store_path() -> PathBuf {
    crate::paths::app_file("clip_meta.json")
}

/// Corrupt copies kept next to the store. Older ones move to an archive
/// folder (never deleted).
const KEEP_CORRUPT: usize = 3;
const CORRUPT_PREFIX: &str = "clip_meta.corrupt-";

/// Neither the file nor its backup could be parsed: keep the broken file under
/// a dated name (the next save would otherwise replace the backup too).
/// At most `KEEP_CORRUPT` copies stay; an unchanged file that was kept
/// before is not copied again (it would add one per launch). Returns the
/// copy that holds this file.
fn keep_unreadable(path: &std::path::Path) -> Option<PathBuf> {
    let bytes = std::fs::read(path).ok()?;
    let dir = path.parent()?.to_path_buf();
    let mut copies: Vec<PathBuf> = std::fs::read_dir(&dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(CORRUPT_PREFIX))
        .map(|e| e.path())
        .collect();
    copies.sort(); // the stamp sorts oldest first
    if let Some(same) = copies.iter().rev().find(|c| std::fs::read(c).is_ok_and(|b| b == bytes)) {
        return Some(same.clone());
    }
    // Two within one second still get two names.
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%.3f");
    let kept = dir.join(format!("{CORRUPT_PREFIX}{stamp}.json"));
    if let Err(e) = std::fs::write(&kept, &bytes) {
        log::error!("[lastshot] clip_meta.json could not be read, and keeping a copy failed: {e}");
        return None;
    }
    log::error!("[lastshot] clip_meta.json could not be read; kept as {}", kept.display());
    copies.push(kept.clone());
    if copies.len() > KEEP_CORRUPT {
        let archive = dir.join("clip_meta-corrupt-archive");
        let _ = std::fs::create_dir_all(&archive);
        for old in copies.drain(..copies.len() - KEEP_CORRUPT) {
            if let Some(name) = old.file_name() {
                let _ = std::fs::rename(&old, archive.join(name));
            }
        }
    }
    Some(kept)
}

/// Tells the user once, after start, when the store could not be used as
/// it was: the file was damaged (a copy was kept) or is held by another
/// program (nothing is written until it lets go). The toast has an "Open
/// folder" button.
pub fn announce(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
    let (notice, dir) = {
        let mut m = state.clip_meta.lock();
        (m.notice.take(), m.path.parent().map(PathBuf::from))
    };
    let Some(notice) = notice else { return };
    let (title, body) = match notice {
        Notice::Corrupt(copy) => (
            "Stars and tags could not be read",
            format!("Your stars, tags and markers file was damaged. A copy was kept as {}.", copy.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()),
        ),
        Notice::Locked => (
            "Stars and tags are read-only for now",
            "Another program has the stars, tags and markers file open. Changes are saved once it is closed.".to_string(),
        ),
    };
    open_folder_toast(app, title, &body, dir);
}

#[cfg(windows)]
fn open_folder_toast(app: &tauri::AppHandle, title: &str, body: &str, dir: Option<PathBuf>) {
    use tauri_winrt_notification::Toast;
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    let installed = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.to_ascii_lowercase()))
        .is_some_and(|p| p.contains(r"\program files"));
    let id = if installed {
        app.config().identifier.clone()
    } else {
        r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe".to_string()
    };
    let Some(open) = dir else {
        crate::toast::show(app, title, body);
        return;
    };
    let h = app.clone();
    let r = Toast::new(&id)
        .title(title)
        .text1(body)
        .sound(if crate::toast::sound_on(app) { Some(tauri_winrt_notification::Sound::Default) } else { None })
        .add_button("Open folder", "open")
        .on_activated(move |action| {
            if action.as_deref() == Some("open") {
                crate::open_safe::open_asked(&h, crate::open_safe::Open::Folder(open.clone()));
            }
            Ok(())
        })
        .show();
    if r.is_err() {
        crate::toast::show(app, title, body);
    }
}

#[cfg(not(windows))]
fn open_folder_toast(app: &tauri::AppHandle, title: &str, body: &str, _dir: Option<PathBuf>) {
    crate::toast::show(app, title, body);
}


#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-meta-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::create_dir_all(&d);
        d
    }

    /// A store backed by a throwaway temp file (never touches the real
    /// `clip_meta.json`). Unique per test so parallel runs never collide.
    fn store(tag: &str) -> ClipMetaStore {
        ClipMetaStore::at(dir(tag).join("clip_meta.json"))
    }


    #[test]
    fn set_favorite_many_stars_all_and_counts_real_changes() {
        let mut s = store("fav");
        let paths = ["/a.mp4".to_string(), "/b.mp4".to_string()];
        assert_eq!(s.set_favorite_many(&paths, true).unwrap(), 2);
        assert!(s.get("/a.mp4").favorite);
        assert!(s.get("/b.mp4").favorite);
        // Re-applying the same value changes nothing.
        assert_eq!(s.set_favorite_many(&paths, true).unwrap(), 0);
        // Unstarring both counts as a change again and leaves no empty record.
        assert_eq!(s.set_favorite_many(&paths, false).unwrap(), 2);
        assert!(!s.get("/a.mp4").favorite);
        assert!(s.entries.is_empty());
    }

    #[test]
    fn unstarring_clips_that_never_had_a_record_writes_nothing() {
        let mut s = store("fav-none");
        let paths = ["/a.mp4".to_string(), "/b.mp4".to_string()];
        assert_eq!(s.set_favorite_many(&paths, false).unwrap(), 0);
        assert!(s.entries.is_empty());
        assert!(!s.path.exists());
    }

    #[test]
    fn set_favorite_many_with_empty_paths_is_a_noop() {
        let mut s = store("fav-empty");
        assert_eq!(s.set_favorite_many(&[], true).unwrap(), 0);
    }

    #[test]
    fn add_tag_many_appends_the_tag_to_each_clip_once() {
        let mut s = store("tag-add");
        let paths = ["/a.mp4".to_string(), "/b.mp4".to_string()];
        assert_eq!(s.add_tag_many(&paths, "clutch").unwrap(), 2);
        assert_eq!(s.get("/a.mp4").tags, vec!["clutch"]);
        // Duplicate add changes nothing, whatever the case.
        assert_eq!(s.add_tag_many(&paths, "clutch").unwrap(), 0);
        assert_eq!(s.add_tag_many(&paths, "CLUTCH").unwrap(), 0);
        assert_eq!(s.get("/b.mp4").tags, vec!["clutch"]);
    }

    #[test]
    fn add_tag_many_cleans_the_tag() {
        let mut s = store("tag-clean");
        let p = ["/a.mp4".to_string()];
        assert_eq!(s.add_tag_many(&p, "  clutch  ").unwrap(), 1);
        assert_eq!(s.get("/a.mp4").tags, vec!["clutch"]);
        // Whitespace-only tags are rejected entirely.
        assert_eq!(s.add_tag_many(&p, "   ").unwrap(), 0);
        // Over-long tags are truncated to MAX_TAG_LEN.
        assert_eq!(s.add_tag_many(&p, &"x".repeat(40)).unwrap(), 1);
        assert_eq!(s.get("/a.mp4").tags, vec!["clutch".to_string(), "x".repeat(24)]);
    }

    #[test]
    fn add_tag_many_stops_at_max_tags() {
        let mut s = store("tag-cap");
        let p = ["/a.mp4".to_string()];
        for i in 0..12 {
            assert_eq!(s.add_tag_many(&p, &format!("tag{i}")).unwrap(), 1);
        }
        assert_eq!(s.add_tag_many(&p, "overflow").unwrap(), 0);
        assert_eq!(s.get("/a.mp4").tags.len(), 12);
    }

    #[test]
    fn remove_tag_many_removes_and_counts_affected_clips() {
        let mut s = store("tag-rm");
        let paths = ["/a.mp4".to_string(), "/b.mp4".to_string()];
        s.add_tag_many(&paths, "clutch").unwrap();
        s.add_tag_many(&paths, "ace").unwrap();
        assert_eq!(s.remove_tag_many(&paths, "clutch").unwrap(), 2);
        assert_eq!(s.get("/a.mp4").tags, vec!["ace"]);
        assert_eq!(s.remove_tag_many(&paths, "clutch").unwrap(), 0);
        let fresh = ["/c.mp4".to_string()];
        assert_eq!(s.remove_tag_many(&fresh, "ace").unwrap(), 0);
    }

    #[test]
    fn batch_changes_persist_to_disk() {
        let mut s = store("persist");
        let paths = ["/a.mp4".to_string()];
        s.set_favorite_many(&paths, true).unwrap();
        s.add_tag_many(&paths, "clutch").unwrap();
        let raw = std::fs::read_to_string(&s.path).unwrap();
        assert!(raw.contains("\"favorite\": true"), "raw: {raw}");
        assert!(raw.contains("clutch"), "raw: {raw}");
    }

    /// A store whose file can never be written: its folder is a file.
    fn broken_store(tag: &str) -> ClipMetaStore {
        let d = dir(tag);
        let blocker = d.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        ClipMetaStore::at(blocker.join("clip_meta.json"))
    }

    #[test]
    fn a_failed_save_is_reported_by_every_path() {
        let mut s = broken_store("fail");
        let p = ["/z.mp4".to_string()];
        assert!(s.set_favorite("/a.mp4", true).is_err());
        assert!(s.set_tags("/a.mp4", vec!["x".into()]).is_err());
        assert!(s.set_markers("/a.mp4", vec![1.0]).is_err());
        assert!(s.set_favorite_many(&p, true).is_err());
        assert!(s.add_tag_many(&p, "t").is_err());
        assert!(s.remove_tag_many(&p, "t").is_err());
        assert!(s.migrate("/a.mp4", "/b.mp4").is_err());
        assert!(s.settle(&live(&[]), &[("/z.mp4".to_string(), Seen::Gone)], 1).is_err());
        // Nothing is lost in memory: the next successful save writes it all.
        assert!(s.get("/z.mp4").favorite);
    }

    #[test]
    fn migrate_merges_into_an_existing_entry_and_many_saves_once() {
        let mut s = store("migrate");
        s.set_favorite("/a.mp4", true).unwrap();
        s.set_tags("/a.mp4", vec!["one".into(), "Two".into()]).unwrap();
        s.set_tags("/b.mp4", vec!["two".into(), "three".into()]).unwrap();
        s.migrate_many(&[("/a.mp4".to_string(), "/b.mp4".to_string()), ("/gone.mp4".to_string(), "/c.mp4".to_string())]).unwrap();
        let b = s.get("/b.mp4");
        assert!(b.favorite);
        assert_eq!(b.tags, vec!["two", "three", "one"]);
        assert!(!s.entries.contains_key("/a.mp4"));
        assert!(!s.entries.contains_key("/c.mp4"));
    }

    #[test]
    fn tags_dedupe_ignoring_case() {
        assert_eq!(clean_tags(vec!["Ace".into(), "ace".into(), " ACE ".into(), "win".into()]), vec!["Ace", "win"]);
    }

    #[test]
    fn v1_files_read_and_extras_live_in_their_own_key() {
        // A v1 entry (floats only) reads; a v1 reader ignores mark_info (it has no such field).
        let e: ClipMetaEntry = serde_json::from_str(r#"{"markers":[1.5,2.0]}"#).unwrap();
        assert_eq!(e.marks(), vec![Mark::at(1.5), Mark::at(2.0)]);
        let mut s = store("keepname");
        s.set_markers("/a.mp4", vec![2.0, 3.0]).unwrap();
        s.entries.get_mut("/a.mp4").unwrap().mark_info.push(Mark { name: Some("x".into()), ..Mark::at(2.0) });
        s.set_markers("/a.mp4", vec![2.0, 4.0]).unwrap();
        let got = s.get("/a.mp4");
        assert_eq!(got.marks()[0].name.as_deref(), Some("x"));
        let raw = serde_json::to_string(&got).unwrap();
        assert!(raw.contains(r#""markers":[2.0,4.0]"#), "{raw}");
        let old: Vec<f32> = serde_json::from_value(serde_json::from_str::<serde_json::Value>(&raw).unwrap()["markers"].clone()).unwrap();
        assert_eq!(old, vec![2.0, 4.0]);
        s.set_markers("/a.mp4", vec![4.0]).unwrap();
        assert!(s.get("/a.mp4").mark_info.is_empty(), "a removed mark takes its extras along");
    }

    #[test]
    fn markers_keep_the_earliest_500() {
        let mut s = store("markers");
        let many: Vec<f32> = (0..600).rev().map(|i| i as f32).collect();
        s.set_markers("/a.mp4", many).unwrap();
        let m = s.get("/a.mp4").markers;
        assert_eq!(m.len(), 500);
        assert_eq!(m[0], 0.0);
        assert_eq!(m[499], 499.0);
    }

    use std::collections::HashSet;

    fn live(paths: &[&str]) -> HashSet<String> {
        paths.iter().map(|p| p.to_string()).collect()
    }

    const DAY: i64 = FORGET_AFTER_SECS;

    #[test]
    fn a_clip_is_forgotten_only_on_the_second_miss_a_day_later() {
        let d = dir("two-misses");
        let mut s = ClipMetaStore::at(d.join("clip_meta.json"));
        let gone = d.join("gone.mp4").to_string_lossy().to_string();
        s.set_favorite(&gone, true).unwrap();
        let none = live(&[]);
        let seen = look(s.paths_not_in(&none));
        assert_eq!(seen, vec![(gone.clone(), Seen::Gone)]);
        // First miss: remembered, not forgotten.
        s.settle(&none, &seen, 1_000).unwrap();
        assert!(s.get(&gone).favorite);
        assert_eq!(s.entries[&gone].missing_since, Some(1_000));
        // A second scan soon after is the same outage, not a second miss.
        s.settle(&none, &seen, 1_000 + DAY - 1).unwrap();
        assert!(s.get(&gone).favorite);
        // Missing again a day later: now it goes.
        s.settle(&none, &seen, 1_000 + DAY).unwrap();
        assert!(s.entries.is_empty());
        // And the decision is on disk.
        assert!(!std::fs::read_to_string(&s.path).unwrap().contains("gone.mp4"));
    }

    #[test]
    fn a_clip_that_comes_back_starts_over() {
        let d = dir("comes-back");
        let mut s = ClipMetaStore::at(d.join("clip_meta.json"));
        let p = d.join("back.mp4").to_string_lossy().to_string();
        s.set_tags(&p, vec!["ace".into()]).unwrap();
        let none = live(&[]);
        s.settle(&none, &[(p.clone(), Seen::Gone)], 10).unwrap();
        assert_eq!(s.entries[&p].missing_since, Some(10));
        // The share reconnects: the clip is listed again.
        s.settle(&live(&[&p]), &[], 20).unwrap();
        assert_eq!(s.entries[&p].missing_since, None);
        // Missing once more much later is a first miss again, not a second.
        s.settle(&none, &[(p.clone(), Seen::Gone)], 10 * DAY).unwrap();
        assert_eq!(s.get(&p).tags, vec!["ace"], "kept after a gap that started over");
    }

    #[test]
    fn an_empty_parent_folder_or_a_missing_one_never_forgets_on_the_first_scan() {
        let d = dir("folders");
        let mut s = ClipMetaStore::at(d.join("clip_meta.json"));
        let present = d.join("present.mp4");
        std::fs::write(&present, b"x").unwrap();
        let present = present.to_string_lossy().to_string();
        // Folder unplugged / share offline.
        let offline = d.join("no-such-drive").join("clip.mp4").to_string_lossy().to_string();
        // Share reconnected but still showing its folder empty.
        let empty_share_clip = d.join("clip-in-empty-share.mp4").to_string_lossy().to_string();
        for k in [&present, &offline, &empty_share_clip] {
            s.set_favorite(k, true).unwrap();
        }
        let none = live(&[]);
        let seen = look(s.paths_not_in(&none));
        let by = |k: &str| seen.iter().find(|(p, _)| p == k).unwrap().1;
        assert_eq!(by(&present), Seen::Here);
        assert_eq!(by(&offline), Seen::FolderUnreachable);
        assert_eq!(by(&empty_share_clip), Seen::Gone);
        // The first scan forgets nothing, whatever it found.
        s.settle(&none, &seen, 5).unwrap();
        assert!(s.get(&present).favorite && s.get(&offline).favorite && s.get(&empty_share_clip).favorite);
        // A year later: Here and unreachable are still kept; only the one in
        // a folder that stayed empty for a day over two scans goes.
        s.settle(&none, &seen, 5 + 400 * DAY).unwrap();
        assert!(s.get(&present).favorite && s.get(&offline).favorite);
        assert_eq!(s.entries[&offline].missing_since, None);
        assert!(!s.entries.contains_key(&empty_share_clip));
        let raw = std::fs::read_to_string(&s.path).unwrap();
        assert!(raw.contains("no-such-drive"));
    }

    #[test]
    fn single_setters_drop_the_record_they_empty() {
        let mut s = store("single");
        assert!(s.set_favorite("/a.mp4", false).unwrap().tags.is_empty());
        s.set_tags("/a.mp4", vec![]).unwrap();
        s.set_markers("/a.mp4", vec![]).unwrap();
        assert!(s.entries.is_empty(), "nothing created for nothing");
        s.set_favorite("/a.mp4", true).unwrap();
        s.set_tags("/a.mp4", vec!["x".into()]).unwrap();
        s.set_markers("/a.mp4", vec![2.0]).unwrap();
        s.set_favorite("/a.mp4", false).unwrap();
        s.set_tags("/a.mp4", vec![]).unwrap();
        assert!(s.entries.contains_key("/a.mp4"), "the marker is still there");
        s.set_markers("/a.mp4", vec![]).unwrap();
        assert!(s.entries.is_empty());
        let raw = std::fs::read_to_string(&s.path).unwrap();
        assert!(!raw.contains("a.mp4"), "{raw}");
    }

    fn write_corrupt(d: &std::path::Path, text: &str) -> PathBuf {
        let p = d.join("clip_meta.json");
        std::fs::write(&p, text).unwrap();
        p
    }

    fn copies(d: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(d)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(CORRUPT_PREFIX))
            .collect()
    }

    #[test]
    fn an_unreadable_file_is_kept_once_however_often_it_is_loaded() {
        let d = dir("corrupt-same");
        let p = write_corrupt(&d, "{ not json");
        for _ in 0..5 {
            let s = ClipMetaStore::load_from(p.clone());
            assert!(matches!(s.notice, Some(Notice::Corrupt(_))));
            assert!(!s.is_read_only());
        }
        let kept = copies(&d);
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(std::fs::read_to_string(d.join(&kept[0])).unwrap(), "{ not json");
    }

    #[test]
    fn at_most_three_corrupt_copies_stay_and_the_older_ones_are_archived() {
        let d = dir("corrupt-cap");
        let p = d.join("clip_meta.json");
        for i in 0..6 {
            write_corrupt(&d, &format!("{{ broken {i}"));
            ClipMetaStore::load_from(p.clone());
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(copies(&d).len(), KEEP_CORRUPT);
        let archived = std::fs::read_dir(d.join("clip_meta-corrupt-archive")).unwrap().count();
        assert_eq!(archived, 3, "nothing is deleted");
        // The newest copy is still in the open.
        let newest = copies(&d).into_iter().max().unwrap();
        assert_eq!(std::fs::read_to_string(d.join(newest)).unwrap(), "{ broken 5");
    }

    #[test]
    fn a_damaged_file_with_a_good_backup_loads_the_backup_keeps_a_copy_and_never_poisons_the_bak() {
        let d = dir("corrupt-bak");
        let p = d.join("clip_meta.json");
        let mut s = ClipMetaStore::at(p.clone());
        s.set_favorite("/a.mp4", true).unwrap();
        s.set_favorite("/b.mp4", true).unwrap(); // the first save is now the .bak
        std::fs::write(&p, "{ torn").unwrap();
        let mut s = ClipMetaStore::load_from(p.clone());
        assert!(s.get("/a.mp4").favorite);
        assert!(s.notice.is_none());
        let kept = copies(&d);
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(std::fs::read_to_string(d.join(&kept[0])).unwrap(), "{ torn");
        // The next save must not replace the good backup with the damaged bytes.
        s.set_favorite("/c.mp4", true).unwrap();
        let bak = std::fs::read_to_string(crate::paths::backup_of(&p)).unwrap();
        assert!(bak.contains("/a.mp4") && !bak.contains("torn"), "{bak}");
    }


    #[test]
    fn recover_never_revives_what_the_user_removed() {
        let d = dir("recover-removed");
        let p = d.join("clip_meta.json");
        let entry = |fav: bool, tags: &[&str]| ClipMetaEntry { favorite: fav, tags: tags.iter().map(|t| t.to_string()).collect(), ..Default::default() };
        // The file on disk (stale for this run's view): both clips starred and tagged.
        let mut disk = ClipMetaStore::at(p.clone());
        disk.entries.insert("/a".into(), entry(true, &["keep", "old"]));
        disk.entries.insert("/b".into(), entry(true, &[]));
        disk.entries.insert("/c".into(), entry(false, &["x"]));
        disk.save().unwrap();
        // This run started from the same copy but could not read the file.
        let mut s = ClipMetaStore::at(p.clone());
        s.entries = disk.entries.clone();
        s.base = disk.entries.clone();
        s.read_only = true;
        s.entries.get_mut("/a").unwrap().favorite = false;
        s.entries.get_mut("/a").unwrap().tags.retain(|t| t != "old");
        s.entries.get_mut("/a").unwrap().tags.push("new".into());
        s.entries.remove("/b"); // unstarred and dropped
        s.entries.insert("/n".into(), entry(true, &[]));
        // Meanwhile the file gained a tag on /c.
        disk.entries.get_mut("/c").unwrap().tags.push("late".into());
        disk.save().unwrap();
        s.save().unwrap();
        let on = ClipMetaStore::load_from(p);
        let a = on.get("/a");
        assert!(!a.favorite, "the removed star must stay removed");
        assert!(a.tags.contains(&"keep".to_string()) && a.tags.contains(&"new".to_string()) && !a.tags.contains(&"old".to_string()), "{:?}", a.tags);
        assert!(!on.entries.contains_key("/b"));
        assert!(on.get("/n").favorite);
        assert_eq!(on.get("/c").tags, vec!["x".to_string(), "late".to_string()]);
    }
    #[cfg(windows)]
    #[test]
    fn a_locked_file_never_leads_to_an_overwrite() {
        use std::os::windows::fs::OpenOptionsExt;
        let d = dir("locked");
        let p = d.join("clip_meta.json");
        let mut first = ClipMetaStore::at(p.clone());
        first.set_favorite("/keep.mp4", true).unwrap();
        let real = std::fs::read_to_string(&p).unwrap();
        // An antivirus-style lock: nobody else may open the file.
        let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
        let mut s = ClipMetaStore::load_from(p.clone());
        assert!(s.is_read_only());
        assert!(matches!(s.notice, Some(Notice::Locked)));
        assert!(copies(&d).is_empty(), "a lock is not damage: no corrupt copy");
        // A change this run is refused for now and the file is untouched.
        assert!(s.set_favorite("/new.mp4", true).is_err());
        drop(held);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), real);
        // The lock is gone: the next save merges and resumes.
        s.set_tags("/new.mp4", vec!["t".into()]).unwrap();
        assert!(!s.is_read_only());
        let raw = std::fs::read_to_string(&p).unwrap();
        assert!(raw.contains("keep.mp4") && raw.contains("new.mp4"), "{raw}");
    }

    #[test]
    fn a_missing_file_is_a_fresh_start_not_an_error() {
        let d = dir("fresh");
        let s = ClipMetaStore::load_from(d.join("clip_meta.json"));
        assert!(!s.is_read_only() && s.notice.is_none() && s.entries.is_empty());
    }
}
