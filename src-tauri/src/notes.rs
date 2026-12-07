//! Notes, built in (Free part): plain files the user owns.
//!
//! A note is a folder `Name.lsnote\` with `note.md` (Markdown; clips, files and
//! folders are fenced blocks tagged `lsclip`, `lsfile`, `lsfolder`, so every
//! other app shows them as plain code), `note.json` (a small sidecar: pin and
//! link records), `assets\` (pasted pictures) and `.history\` (earlier
//! versions: the fear-undo). A loose `Name.md` in the notes folder is a note
//! too, so a folder of Markdown files (an Obsidian vault) just works.
//!
//! The id of a note is its path below the notes folder with `/` and without
//! `.lsnote` (`Sessions/2026-12-02 Valorant`); a loose file keeps its `.md`.
//!
//! Every write is atomic (`paths::write_atomic` + a `.bak` of the last good
//! text), so a crash or a full disk leaves the old text or the new one. Every
//! command that looks at a disk runs on a blocking thread: the notes folder can
//! be on a share that does not answer.
//!
//! Session pages: when a clip is saved (or a mark is made) and "Session pages"
//! is on, a dated page for the game is created and the moment is appended to
//! it, in Rust, so it works with every window closed.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const EXT: &str = "lsnote";
const TEXT: &str = "note.md";
const SIDECAR: &str = "note.json";
const HISTORY: &str = ".history";
const KEEP_VERSIONS: usize = 50;
const SNAPSHOT_EVERY_MS: i64 = 5 * 60 * 1000;
const MAX_NOTE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_NOTES: usize = 20_000;
const MAX_DEPTH: usize = 8;

// ------------------------------------------------------------ prefs

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefs {
    /// The notes folder ("" = the default one).
    #[serde(default)]
    pub dir: String,
    /// Write a session page for each play session.
    #[serde(default = "yes")]
    pub session: bool,
}
fn yes() -> bool {
    true
}
impl Default for Prefs {
    fn default() -> Self {
        Prefs { dir: String::new(), session: true }
    }
}

fn prefs_file() -> PathBuf {
    crate::paths::app_file("notes.json")
}

static WATCH: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(2);

/// The background watcher also runs for session pages (a game closing ends the session).
pub fn watch_sessions() -> bool {
    use std::sync::atomic::Ordering::Relaxed;
    if WATCH.load(Relaxed) == 2 {
        WATCH.store(prefs().session as u8, Relaxed);
    }
    WATCH.load(Relaxed) == 1
}

pub fn prefs() -> Prefs {
    crate::paths::load_state(&prefs_file(), |s| serde_json::from_str::<Prefs>(s).ok()).unwrap_or_default()
}

fn default_root() -> PathBuf {
    if crate::startup::is_test_instance() {
        return crate::paths::app_data_dir().join("Notes");
    }
    match std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        Some(p) => PathBuf::from(p).join("Documents").join("Lastshot Notes"),
        None => crate::paths::app_data_dir().join("Notes"),
    }
}

pub fn root() -> PathBuf {
    let p = prefs();
    if p.dir.trim().is_empty() {
        default_root()
    } else {
        PathBuf::from(p.dir.trim())
    }
}

// ------------------------------------------------------------ names and ids

/// A file name for `name`: Windows-safe, never empty, at most 80 characters.
pub fn safe_name(name: &str) -> String {
    let n = crate::projects::safe_name(name);
    if n == "Project" && !name.trim().eq_ignore_ascii_case("project") {
        "Untitled".into()
    } else {
        n
    }
}

/// A path below the notes folder, `/`-separated, that cannot leave it.
fn clean_rel(rel: &str) -> Result<String, String> {
    let mut out: Vec<&str> = Vec::new();
    for seg in rel.split(['/', '\\']) {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if seg == ".." || seg == "." || seg.contains([':', '<', '>', '"', '|', '?', '*']) || seg.ends_with('.') {
            return Err("not a place in the notes folder".into());
        }
        out.push(seg);
    }
    Ok(out.join("/"))
}

struct Where {
    /// The text file (`note.md` in the folder, or the loose `.md`).
    text: PathBuf,
    /// The note's folder (folder form) or None (a loose file).
    dir: Option<PathBuf>,
}

/// A note id that is a full path (`C:/Docs/readme.md`, `//server/share/a.md`):
/// a Markdown file outside the notes folder, opened and saved in place (the
/// "open this .md in Lastshot" route). Only `.md`/`.markdown`, never `..`.
pub fn external_path(id: &str) -> Option<PathBuf> {
    let b = id.as_bytes();
    let drive = b.len() > 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\');
    let unc = id.starts_with("//") || id.starts_with("\\\\");
    if !drive && !unc {
        return None;
    }
    let lower = id.to_ascii_lowercase();
    if !(lower.ends_with(".md") || lower.ends_with(".markdown")) || id.split(['/', '\\']).any(|s| s == ".." || s.contains(['<', '>', '"', '|', '?', '*'])) {
        return None;
    }
    Some(PathBuf::from(id.replace('/', "\\")))
}

fn locate(root: &Path, id: &str) -> Result<Where, String> {
    if let Some(p) = external_path(id) {
        return Ok(Where { text: p, dir: None });
    }
    let id = clean_rel(id)?;
    if id.is_empty() {
        return Err("no note".into());
    }
    if id.to_ascii_lowercase().ends_with(".md") {
        return Ok(Where { text: root.join(&id), dir: None });
    }
    let dir = root.join(format!("{id}.{EXT}"));
    Ok(Where { text: dir.join(TEXT), dir: Some(dir) })
}

fn id_of(root: &Path, p: &Path) -> Option<String> {
    let rel = p.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    Some(rel.strip_suffix(&format!(".{EXT}")).map(str::to_string).unwrap_or(rel))
}

fn unique(dir: &Path, stem: &str, ext: Option<&str>) -> PathBuf {
    let name = |n: u32| {
        let s = if n == 1 { stem.to_string() } else { format!("{stem} ({n})") };
        match ext {
            Some(e) => format!("{s}.{e}"),
            None => s,
        }
    };
    let mut n = 1;
    loop {
        let p = dir.join(name(n));
        if !p.exists() {
            return p;
        }
        n += 1;
    }
}

fn mtime_ms(p: &Path) -> i64 {
    std::fs::metadata(p)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ------------------------------------------------------------ reading a note's shape

/// What the list shows about a note: first lines, task count, tags.
#[derive(Debug, Default, PartialEq)]
pub struct Shape {
    pub title: String,
    pub preview: String,
    pub done: u32,
    pub total: u32,
    pub tags: Vec<String>,
    pub clips: u32,
}

pub fn shape_of(text: &str) -> Shape {
    let mut s = Shape::default();
    let mut fence = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            if !fence && t.starts_with("```lsclip") {
                s.clips += 1;
            }
            fence = !fence;
            continue;
        }
        if fence || t.is_empty() {
            continue;
        }
        if t.starts_with("- [ ]") || t.starts_with("* [ ]") {
            s.total += 1;
        } else if t.starts_with("- [x]") || t.starts_with("- [X]") || t.starts_with("* [x]") || t.starts_with("* [X]") {
            s.total += 1;
            s.done += 1;
        }
        if s.title.is_empty() && t.starts_with('#') {
            let h = t.trim_start_matches('#').trim();
            if !h.is_empty() && t.starts_with("# ") {
                s.title = h.chars().take(100).collect();
                continue;
            }
        }
        // A picture line or a rule is not text for the list's preview (the welcome note starts with a banner).
        let picture_or_rule = (t.starts_with("![") && t.ends_with(')')) || (t.len() >= 3 && t.chars().all(|c| c == '-' || c == '*' || c == '_' || c == ' '));
        if s.preview.chars().count() < 140 && !t.starts_with('#') && !picture_or_rule {
            let plain = t.trim_start_matches(['-', '*', '>', ' ']).trim_start_matches("[ ]").trim_start_matches("[x]").trim().replace("**", "").replace("**", "").replace('`', "");
            if !plain.is_empty() {
                if !s.preview.is_empty() {
                    s.preview.push(' ');
                }
                s.preview.push_str(&plain);
            }
        }
        for tag in tags_in(t) {
            if !s.tags.contains(&tag) && s.tags.len() < 12 {
                s.tags.push(tag);
            }
        }
    }
    s.preview = s.preview.chars().take(160).collect();
    s
}

/// `#tag` words in a line (not a heading, not inside a word, with a letter in it).
fn tags_in(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let b: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < b.len() {
        if b[i] == '#' && (i == 0 || b[i - 1].is_whitespace() || b[i - 1] == '(') {
            let mut j = i + 1;
            while j < b.len() && (b[j].is_alphanumeric() || matches!(b[j], '_' | '-' | '/')) {
                j += 1;
            }
            let w: String = b[i + 1..j].iter().collect();
            if !w.is_empty() && w.chars().any(|c| c.is_alphabetic()) && j > i + 1 && !(i == 0 && b.get(1) == Some(&'#')) {
                out.push(w.to_lowercase());
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    out
}

fn read_head(p: &Path, cap: u64) -> String {
    use std::io::Read;
    let Ok(f) = std::fs::File::open(p) else { return String::new() };
    let mut buf = Vec::new();
    let _ = f.take(cap).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

// ------------------------------------------------------------ list

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfo {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub title: String,
    pub preview: String,
    pub modified_ms: i64,
    pub bytes: u64,
    pub done: u32,
    pub total: u32,
    pub clips: u32,
    pub tags: Vec<String>,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteList {
    pub root: String,
    pub notes: Vec<NoteInfo>,
    pub folders: Vec<String>,
    /// The notes folder was not there (a drive that is gone): the list is empty, not wrong.
    pub missing: bool,
    pub truncated: bool,
}

fn pinned_in(dir: &Path) -> bool {
    std::fs::read(dir.join(SIDECAR))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get("pinned").and_then(|p| p.as_bool()))
        .unwrap_or(false)
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut NoteList) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if out.notes.len() >= MAX_NOTES {
            out.truncated = true;
            return;
        }
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if let Some(stem) = name.strip_suffix(&format!(".{EXT}")) {
                let text = p.join(TEXT);
                let meta = std::fs::metadata(&text).ok();
                let modified = if meta.is_some() { mtime_ms(&text) } else { mtime_ms(&p) };
                out.notes.push(info(root, &p, stem, &read_head(&text, 64 * 1024), modified, meta.map_or(0, |m| m.len()), pinned_in(&p)));
            } else if depth < MAX_DEPTH {
                if let Some(id) = id_of(root, &p) {
                    out.folders.push(id);
                }
                walk(root, &p, depth + 1, out);
            }
        } else if ft.is_file() && name.to_ascii_lowercase().ends_with(".md") {
            let stem = &name[..name.len() - 3];
            let m = std::fs::metadata(&p).ok();
            out.notes.push(info(root, &p, stem, &read_head(&p, 64 * 1024), mtime_ms(&p), m.map_or(0, |m| m.len()), false));
        }
    }
}

fn info(root: &Path, p: &Path, stem: &str, head: &str, modified_ms: i64, bytes: u64, pinned: bool) -> NoteInfo {
    let sh = shape_of(head);
    let id = id_of(root, p).unwrap_or_default();
    let folder = id.rsplit_once('/').map(|(f, _)| f.to_string()).unwrap_or_default();
    NoteInfo {
        id,
        name: stem.to_string(),
        folder,
        title: if sh.title.is_empty() { stem.to_string() } else { sh.title },
        preview: sh.preview,
        modified_ms,
        bytes,
        done: sh.done,
        total: sh.total,
        clips: sh.clips,
        tags: sh.tags,
        pinned,
    }
}

pub fn list(root: &Path) -> NoteList {
    let mut out = NoteList { root: root.to_string_lossy().to_string(), notes: vec![], folders: vec![], missing: !root.exists(), truncated: false };
    if !out.missing {
        walk(root, root, 0, &mut out);
    }
    out.notes.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    out.folders.sort();
    out
}

// ------------------------------------------------------------ search

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    pub name: String,
    pub line: u32,
    pub snippet: String,
    pub score: u32,
}

pub fn search(root: &Path, query: &str, limit: usize) -> Vec<Hit> {
    let words: Vec<String> = query.split_whitespace().map(|w| w.to_lowercase()).filter(|w| !w.is_empty()).collect();
    if words.is_empty() {
        return vec![];
    }
    let l = list(root);
    let mut hits: Vec<(Hit, i64)> = Vec::new();
    for n in &l.notes {
        let Ok(w) = locate(root, &n.id) else { continue };
        let text = read_head(&w.text, 2 * 1024 * 1024);
        let low = text.to_lowercase();
        let name_low = n.name.to_lowercase();
        if !words.iter().all(|x| low.contains(x) || name_low.contains(x)) {
            continue;
        }
        let mut score = 1;
        for (i, x) in words.iter().enumerate() {
            if name_low.contains(x) {
                // A name match counts 100; the words asked first count a little more, so a tie between two names never depends on the file times.
                score += 100 + (words.len() - i) as u32;
            }
            score += (low.matches(x.as_str()).count() as u32).min(50);
        }
        let first = &words[0];
        let (line, snippet) = text
            .lines()
            .enumerate()
            .find(|(_, l)| l.to_lowercase().contains(first.as_str()))
            .map(|(i, l)| (i as u32 + 1, l.trim().chars().take(160).collect::<String>()))
            .unwrap_or((0, n.preview.clone()));
        hits.push((Hit { id: n.id.clone(), name: n.name.clone(), line, snippet, score }, n.modified_ms));
    }
    hits.sort_by(|a, b| b.0.score.cmp(&a.0.score).then(b.1.cmp(&a.1)));
    hits.into_iter().take(limit).map(|(h, _)| h).collect()
}

// ------------------------------------------------------------ read and write

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteFile {
    pub text: String,
    pub sidecar: String,
    pub modified_ms: i64,
    /// The folder of this note (for pictures and pinned files).
    pub dir: String,
    /// The text could not be written (a read-only file).
    pub readonly: bool,
}

pub fn read(root: &Path, id: &str) -> Result<NoteFile, String> {
    let w = locate(root, id)?;
    let meta = std::fs::metadata(&w.text).map_err(|_| "This note is not there any more.".to_string())?;
    if meta.len() > MAX_NOTE_BYTES {
        return Err(format!("This note is {} MB: too big to edit here. Open it in another editor.", meta.len() / (1024 * 1024)));
    }
    let text = crate::paths::load_state(&w.text, |s| Some(s.to_string())).ok_or_else(|| "This note could not be read (is it open in another app?).".to_string())?;
    let sidecar = w.dir.as_ref().and_then(|d| std::fs::read_to_string(d.join(SIDECAR)).ok()).unwrap_or_default();
    let dir = w.dir.clone().or_else(|| w.text.parent().map(Path::to_path_buf)).unwrap_or_default();
    Ok(NoteFile { text, sidecar, modified_ms: mtime_ms(&w.text), dir: dir.to_string_lossy().to_string(), readonly: meta.permissions().readonly() })
}

fn history_dir(root: &Path, w: &Where, id: &str) -> PathBuf {
    match &w.dir {
        Some(d) => d.join(HISTORY),
        None => root.join(".lsnotes-history").join(safe_name(id)),
    }
}

fn snapshot(root: &Path, w: &Where, id: &str, now_ms: i64) {
    let Ok(cur) = std::fs::read_to_string(&w.text) else { return };
    if cur.trim().is_empty() {
        return;
    }
    let hd = history_dir(root, w, id);
    let mut stamps: Vec<i64> = std::fs::read_dir(&hd)
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".md").and_then(|s| s.parse::<i64>().ok())).collect())
        .unwrap_or_default();
    stamps.sort_unstable();
    if let Some(last) = stamps.last() {
        if now_ms - last < SNAPSHOT_EVERY_MS {
            return;
        }
        // The same text as the newest version: nothing new to keep.
        if std::fs::read_to_string(hd.join(format!("{last}.md"))).is_ok_and(|t| t == cur) {
            return;
        }
    }
    if std::fs::create_dir_all(&hd).is_ok() && std::fs::write(hd.join(format!("{now_ms}.md")), cur).is_ok() {
        stamps.push(now_ms);
        while stamps.len() > KEEP_VERSIONS {
            let old = stamps.remove(0);
            let _ = std::fs::remove_file(hd.join(format!("{old}.md")));
        }
    }
}

/// Saves a note. `base_ms`: the change time the editor last saw; when the file
/// changed on disk since (a sync tool, another editor, a session page) and
/// `force` is not set the answer is `CHANGED`, so nothing is overwritten.
pub fn write(root: &Path, id: &str, text: &str, sidecar: Option<&str>, base_ms: Option<i64>, force: bool) -> Result<i64, String> {
    if text.len() as u64 > MAX_NOTE_BYTES {
        return Err("This note is too big to save here (over 8 MB).".into());
    }
    let w = locate(root, id)?;
    if w.text.exists() {
        if !force && base_ms.is_some_and(|b| mtime_ms(&w.text) != b) {
            return Err("CHANGED".into());
        }
        snapshot(root, &w, id, chrono::Utc::now().timestamp_millis());
    }
    put_text(&w, id, text.as_bytes())?;
    if let (Some(d), Some(sc)) = (&w.dir, sidecar) {
        if serde_json::from_str::<serde_json::Value>(sc).is_ok() {
            let _ = crate::paths::write_atomic(&d.join(SIDECAR), sc.as_bytes());
        }
    }
    Ok(mtime_ms(&w.text))
}

/// Writes a note's text. A note in the notes folder keeps its `.bak` (the
/// state-file rule); a file somewhere else (an opened `.md`) is the user's
/// own: written in one step, with no `.bak` left beside it.
fn put_text(w: &Where, id: &str, bytes: &[u8]) -> Result<(), String> {
    let r = if external_path(id).is_some() { crate::paths::write_atomic(&w.text, bytes) } else { crate::paths::save_state(&w.text, bytes) };
    r.map_err(save_error)
}

fn save_error(e: std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        PermissionDenied => "Windows would not let Lastshot write here. If Controlled folder access (ransomware protection) is on, allow Lastshot in Windows Security, or pick another notes folder in Settings.".into(),
        StorageFull => "Not saved: the disk is full. Your text is still on screen; free some space.".into(),
        _ if e.raw_os_error() == Some(112) => "Not saved: the disk is full. Your text is still on screen; free some space.".into(),
        _ => format!("Not saved: {e}"),
    }
}

pub fn create(root: &Path, folder: &str, name: &str, text: &str) -> Result<String, String> {
    let folder = clean_rel(folder)?;
    let parent = if folder.is_empty() { root.to_path_buf() } else { root.join(&folder) };
    std::fs::create_dir_all(&parent).map_err(|e| save_error(e))?;
    let dir = unique(&parent, &safe_name(name), Some(EXT));
    crate::paths::write_atomic(&dir.join(TEXT), text.as_bytes()).map_err(save_error)?;
    id_of(root, &dir).ok_or_else(|| "could not make the note".to_string())
}

pub fn rename(root: &Path, id: &str, name: &str) -> Result<String, String> {
    let w = locate(root, id)?;
    let from = w.dir.clone().unwrap_or_else(|| w.text.clone());
    let parent = from.parent().ok_or("no folder")?.to_path_buf();
    let stem = safe_name(name);
    let same = from.file_stem().is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(&stem));
    let to = if same { from.clone() } else { unique(&parent, &stem, Some(if w.dir.is_some() { EXT } else { "md" })) };
    if to != from {
        std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
    }
    id_of(root, &to).ok_or_else(|| "could not rename".to_string())
}

pub fn move_to(root: &Path, id: &str, folder: &str) -> Result<String, String> {
    let w = locate(root, id)?;
    let from = w.dir.clone().unwrap_or_else(|| w.text.clone());
    let folder = clean_rel(folder)?;
    let parent = if folder.is_empty() { root.to_path_buf() } else { root.join(&folder) };
    std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    if from.parent() == Some(parent.as_path()) {
        return id_of(root, &from).ok_or_else(|| "bad note".to_string());
    }
    let stem = from.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Note".into());
    let to = unique(&parent, &stem, Some(if w.dir.is_some() { EXT } else { "md" }));
    std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
    id_of(root, &to).ok_or_else(|| "could not move".to_string())
}

pub fn recycle_note(root: &Path, id: &str) -> Result<(), String> {
    let w = locate(root, id)?;
    let p = w.dir.unwrap_or(w.text);
    crate::library_ops::recycle(&[p.to_string_lossy().to_string()])
}

pub fn folder_new(root: &Path, parent: &str, name: &str) -> Result<String, String> {
    let parent = clean_rel(parent)?;
    let base = if parent.is_empty() { root.to_path_buf() } else { root.join(&parent) };
    let p = unique(&base, &safe_name(name), None);
    std::fs::create_dir_all(&p).map_err(save_error)?;
    id_of(root, &p).ok_or_else(|| "could not make the folder".to_string())
}

pub fn folder_rename(root: &Path, folder: &str, name: &str) -> Result<String, String> {
    let f = clean_rel(folder)?;
    if f.is_empty() {
        return Err("not a folder".into());
    }
    let from = root.join(&f);
    let to = unique(from.parent().ok_or("no folder")?, &safe_name(name), None);
    if to != from {
        std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
    }
    id_of(root, &to).ok_or_else(|| "could not rename".to_string())
}

pub fn folder_recycle(root: &Path, folder: &str) -> Result<(), String> {
    let f = clean_rel(folder)?;
    if f.is_empty() {
        return Err("not a folder".into());
    }
    crate::library_ops::recycle(&[root.join(f).to_string_lossy().to_string()])
}

// ------------------------------------------------------------ pictures

pub fn asset_save(root: &Path, id: &str, hint: &str, data: &[u8]) -> Result<String, String> {
    let w = locate(root, id)?;
    let (dir, rel_prefix) = match &w.dir {
        Some(d) => (d.join("assets"), "assets".to_string()),
        None => {
            let stem = w.text.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            (w.text.parent().unwrap_or(root).join(format!("{stem}.assets")), format!("{stem}.assets"))
        }
    };
    let ext = Path::new(hint).extension().map(|e| e.to_string_lossy().to_lowercase()).filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif")).unwrap_or_else(|| "png".into());
    let stem = {
        let s = Path::new(hint).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if s.trim().is_empty() || s == "image" { format!("pasted-{}", chrono::Local::now().format("%Y%m%d-%H%M%S")) } else { safe_name(&s) }
    };
    let dest = unique(&dir, &stem, Some(&ext));
    crate::paths::write_atomic(&dest, data).map_err(save_error)?;
    Ok(format!("{rel_prefix}/{}", dest.file_name().unwrap_or_default().to_string_lossy()))
}

// ------------------------------------------------------------ history

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub ms: i64,
    pub bytes: u64,
}

pub fn versions(root: &Path, id: &str) -> Result<Vec<Version>, String> {
    let w = locate(root, id)?;
    let hd = history_dir(root, &w, id);
    let mut v: Vec<Version> = std::fs::read_dir(&hd)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let ms = e.file_name().to_string_lossy().strip_suffix(".md")?.parse::<i64>().ok()?;
                    Some(Version { ms, bytes: e.metadata().map(|m| m.len()).unwrap_or(0) })
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.ms.cmp(&a.ms));
    Ok(v)
}

pub fn version_text(root: &Path, id: &str, ms: i64) -> Result<String, String> {
    let w = locate(root, id)?;
    std::fs::read_to_string(history_dir(root, &w, id).join(format!("{ms}.md"))).map_err(|_| "That version is gone.".to_string())
}

// ------------------------------------------------------------ append (session pages, quick capture)

/// Adds `add` at the end of a note (a line break first when needed); creates
/// the note with `fresh` first when it is not there. Returns the note's id.
pub fn append(root: &Path, id: &str, fresh: &str, add: &str) -> Result<String, String> {
    let w = locate(root, id)?;
    let mut text = if w.text.exists() { std::fs::read_to_string(&w.text).map_err(|e| e.to_string())? } else { fresh.to_string() };
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(add);
    if !text.ends_with('\n') {
        text.push('\n');
    }
    if w.text.exists() {
        snapshot(root, &w, id, chrono::Utc::now().timestamp_millis());
    }
    put_text(&w, id, text.as_bytes())?;
    clean_rel(id)
}

/// Files a card points at: do they exist, and where did they go.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatQ {
    pub path: String,
    /// The NTFS id kept when the card was made (`file_id`), to find it after a move.
    pub file_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatA {
    pub exists: bool,
    pub dir: bool,
    pub size: u64,
    pub modified_ms: i64,
    pub file_id: Option<String>,
    /// Where the file is now when it is not at `path` (found by its id).
    pub moved_to: Option<String>,
    /// The drive's letter is not there (a USB stick that is out).
    pub drive_gone: bool,
}

pub fn stat(q: &StatQ) -> StatA {
    let p = Path::new(&q.path);
    let meta = std::fs::metadata(p).ok();
    let mut a = StatA { exists: meta.is_some(), dir: meta.as_ref().is_some_and(|m| m.is_dir()), size: meta.as_ref().map_or(0, |m| m.len()), modified_ms: if meta.is_some() { mtime_ms(p) } else { 0 }, file_id: None, moved_to: None, drive_gone: false };
    if meta.is_some() {
        a.file_id = crate::file_id::id_of(p);
    } else {
        let root: String = q.path.chars().take(3).collect();
        a.drive_gone = root.len() == 3 && root.as_bytes()[1] == b':' && !Path::new(&root).exists();
        if !a.drive_gone {
            if let Some(id) = &q.file_id {
                a.moved_to = crate::file_id::path_of(p, id).filter(|m| Path::new(m).exists());
                if let Some(m) = &a.moved_to {
                    let mp = Path::new(m);
                    a.exists = true;
                    a.dir = mp.is_dir();
                    a.size = std::fs::metadata(mp).map(|m| m.len()).unwrap_or(0);
                    a.modified_ms = mtime_ms(mp);
                    a.file_id = Some(id.clone());
                }
            }
        }
    }
    a
}

// ------------------------------------------------------------ session pages

struct Session {
    id: String,
    game: String,
    last_ms: i64,
}
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
const SESSION_GAP_MS: i64 = 3 * 60 * 60 * 1000;

fn session_note(root: &Path, game: &str, now: chrono::DateTime<chrono::Local>) -> Result<String, String> {
    let now_ms = now.timestamp_millis();
    {
        let s = SESSION.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = s.as_ref() {
            if s.game == game && now_ms - s.last_ms < SESSION_GAP_MS && locate(root, &s.id).is_ok_and(|w| w.text.exists()) {
                return Ok(s.id.clone());
            }
        }
    }
    let name = format!("{} {}", now.format("%Y-%m-%d"), if game.is_empty() { "Session" } else { game });
    let folder = "Sessions";
    let carried = carried_over(root, folder);
    let mut text = format!("{}\n\n", now.format("%A %-d %B %Y, started %H:%M"));
    if !carried.is_empty() {
        text.push_str("## From last time\n\n");
        for l in &carried {
            text.push_str(l);
            text.push('\n');
        }
        text.push('\n');
    }
    text.push_str("## Notes\n\n\n## Moments\n\n");
    let id = create(root, folder, &name, &text)?;
    *SESSION.lock().unwrap_or_else(|e| e.into_inner()) = Some(Session { id: id.clone(), game: game.to_string(), last_ms: now_ms });
    Ok(id)
}

/// The unchecked to-dos of the newest earlier session page ("ghost from yesterday").
fn carried_over(root: &Path, folder: &str) -> Vec<String> {
    let l = list(&root.join(folder));
    let Some(prev) = l.notes.first() else { return vec![] };
    let Ok(f) = read(&root.join(folder), &prev.id) else { return vec![] };
    let mut out = Vec::new();
    let mut fence = false;
    for line in f.text.lines() {
        if line.trim_start().starts_with("```") {
            fence = !fence;
        }
        if !fence && (line.trim_start().starts_with("- [ ] ") && line.trim().len() > 6) && out.len() < 12 {
            out.push(line.trim().to_string());
        }
    }
    out
}

/// A real game closed: the running session page says so and ends (the next clip starts a new page).
pub fn on_game_exit(exe: &str, played_s: u64) {
    if !prefs().session {
        return;
    }
    let taken = SESSION.lock().unwrap_or_else(|e| e.into_inner()).take();
    let Some(s) = taken else { return };
    let now = chrono::Local::now();
    if now.timestamp_millis() - s.last_ms >= SESSION_GAP_MS {
        return;
    }
    let stem = exe.trim_end_matches(".exe");
    let line = format!("- {} {} closed (played {} min)
", now.format("%H:%M"), if s.game.is_empty() { stem } else { &s.game }, (played_s + 30) / 60);
    if let Err(e) = append(&root(), &s.id, "", &line) {
        log::warn!("[notes] session end not written: {e}");
    }
}

fn touch_session(id: &str, now_ms: i64) {
    if let Some(s) = SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        if s.id == id {
            s.last_ms = now_ms;
        }
    }
}

pub fn clip_block(path: &str, title: &str, len_s: f32, size: u64, made_ms: i64) -> String {
    format!("```lsclip\npath: {path}\ntitle: {}\nlen: {:.1}\nsize: {size}\nmade: {made_ms}\n```\n", title.replace('\n', " "), len_s)
}

/// A clip was saved: it lands on the session page of its game.
pub fn on_clip_saved(clip: &crate::media::library::ClipMetadata, triggered_by: &str) {
    if !prefs().session || triggered_by == "editor" {
        return;
    }
    let root = root();
    let now = chrono::Local::now();
    // A play session is a game's: clips of the desktop do not start one.
    let Some(game) = clip.game.clone().filter(|g| !g.trim().is_empty()) else { return };
    let res = session_note(&root, &game, now).and_then(|id| {
        let line = format!("- {} saved a clip ({:.0} s)\n\n{}", now.format("%H:%M"), clip.duration_seconds, clip_block(&clip.path, &clip.title, clip.duration_seconds, clip.size_bytes, clip.created_unix_ms));
        append(&root, &id, "", &line).map(|id| {
            touch_session(&id, now.timestamp_millis());
            id
        })
    });
    if let Err(e) = res {
        log::warn!("[notes] session page not written: {e}");
    }
}

/// The mark key was pressed: a time line lands on the running session page.
pub fn on_mark() {
    if !prefs().session {
        return;
    }
    let root = root();
    let now = chrono::Local::now();
    // Marks go to the running session; with none yet, a page for no game in particular.
    let running = SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| (s.id.clone(), s.game.clone(), s.last_ms));
    let game = match running {
        Some((_, g, last)) if now.timestamp_millis() - last < SESSION_GAP_MS => g,
        _ => crate::foreground::foreground_exe().map(|e| e.trim_end_matches(".exe").to_string()).unwrap_or_default(),
    };
    if game.trim().is_empty() {
        return;
    }
    let res = session_note(&root, &game, now).and_then(|id| append(&root, &id, "", &format!("- {} marked a moment\n", now.format("%H:%M"))).map(|id| {
        touch_session(&id, now.timestamp_millis());
    }));
    if let Err(e) = res {
        log::warn!("[notes] mark not written: {e}");
    }
}

// ------------------------------------------------------------ commands

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsOut {
    pub dir: String,
    pub default_dir: String,
    pub session: bool,
}

#[tauri::command]
pub async fn notes_prefs() -> Result<PrefsOut, String> {
    blocking(|| PrefsOut { dir: root().to_string_lossy().to_string(), default_dir: default_root().to_string_lossy().to_string(), session: prefs().session }).await
}

/// `dir`: the notes folder ("" = the default); `session`: session pages on or off.
#[tauri::command]
pub async fn notes_set_prefs(app: tauri::AppHandle, dir: Option<String>, session: Option<bool>) -> Result<(), String> {
    let r = blocking(move || {
        let mut p = prefs();
        if let Some(d) = dir {
            let d = d.trim().to_string();
            if !d.is_empty() {
                std::fs::create_dir_all(&d).map_err(|e| format!("Cannot use that folder: {e}"))?;
            }
            p.dir = d;
        }
        if let Some(s) = session {
            p.session = s;
            WATCH.store(s as u8, std::sync::atomic::Ordering::Relaxed);
        }
        let json = serde_json::to_string_pretty(&p).map_err(|e| e.to_string())?;
        crate::paths::save_state(&prefs_file(), json.as_bytes()).map_err(|e| e.to_string())
    })
    .await?;
    crate::background::sync(&app);
    r
}

#[tauri::command]
pub async fn notes_list() -> Result<NoteList, String> {
    blocking(|| {
        let r = root();
        let _ = std::fs::create_dir_all(&r);
        list(&r)
    })
    .await
}

#[tauri::command]
pub async fn notes_search(query: String, limit: Option<usize>) -> Result<Vec<Hit>, String> {
    blocking(move || search(&root(), &query, limit.unwrap_or(60).min(200))).await
}

#[tauri::command]
pub async fn note_read(app: tauri::AppHandle, id: String) -> Result<NoteFile, String> {
    use tauri::Manager;
    blocking(move || {
        let f = read(&root(), &id)?;
        // Pictures in the note's folder are shown through the media scope.
        // An opened .md in a drive's top folder shows only that folder's pictures, not the whole drive.
        let top = Path::new(&f.dir).parent().is_none() || Path::new(&f.dir).parent().is_some_and(|p| p.as_os_str().is_empty());
        let _ = app.asset_protocol_scope().allow_directory(Path::new(&f.dir), !(external_path(&id).is_some() && top));
        Ok(f)
    })
    .await?
}

#[tauri::command]
pub async fn note_stat_time(id: String) -> Result<i64, String> {
    blocking(move || locate(&root(), &id).map(|w| mtime_ms(&w.text))).await?
}

#[tauri::command]
pub async fn note_write(id: String, text: String, sidecar: Option<String>, base_ms: Option<i64>, force: Option<bool>) -> Result<i64, String> {
    blocking(move || write(&root(), &id, &text, sidecar.as_deref(), base_ms, force.unwrap_or(false))).await?
}

#[tauri::command]
pub async fn note_create(folder: String, name: String, text: String) -> Result<String, String> {
    blocking(move || create(&root(), &folder, &name, &text)).await?
}

/// Today's note (made from `fresh` when it is not there yet); the id.
#[tauri::command]
pub async fn note_today(fresh: String) -> Result<String, String> {
    blocking(move || {
        let r = root();
        let id = format!("Daily/{}", chrono::Local::now().format("%Y-%m-%d"));
        let w = locate(&r, &id)?;
        if !w.text.exists() {
            create(&r, "Daily", &chrono::Local::now().format("%Y-%m-%d").to_string(), &fresh)?;
        }
        Ok(id)
    })
    .await?
}

#[tauri::command]
pub async fn note_append(id: String, fresh: String, text: String) -> Result<String, String> {
    blocking(move || append(&root(), &id, &fresh, &text)).await?
}

#[tauri::command]
pub async fn note_rename(id: String, name: String) -> Result<String, String> {
    blocking(move || rename(&root(), &id, &name)).await?
}

#[tauri::command]
pub async fn note_move(id: String, folder: String) -> Result<String, String> {
    blocking(move || move_to(&root(), &id, &folder)).await?
}

#[tauri::command]
pub async fn note_recycle(id: String) -> Result<(), String> {
    blocking(move || recycle_note(&root(), &id)).await?
}

#[tauri::command]
pub async fn note_folder_new(parent: String, name: String) -> Result<String, String> {
    blocking(move || folder_new(&root(), &parent, &name)).await?
}

#[tauri::command]
pub async fn note_folder_rename(folder: String, name: String) -> Result<String, String> {
    blocking(move || folder_rename(&root(), &folder, &name)).await?
}

#[tauri::command]
pub async fn note_folder_recycle(folder: String) -> Result<(), String> {
    blocking(move || folder_recycle(&root(), &folder)).await?
}

/// A picture pasted or dropped into a note, as base64 (the webview has no file path for it).
#[tauri::command]
pub async fn note_asset(id: String, hint: String, data: String) -> Result<String, String> {
    use base64::Engine;
    blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|_| "not a picture".to_string())?;
        if bytes.len() > 40 * 1024 * 1024 {
            return Err("That picture is over 40 MB.".to_string());
        }
        asset_save(&root(), &id, &hint, &bytes)
    })
    .await?
}

#[tauri::command]
pub async fn note_versions(id: String) -> Result<Vec<Version>, String> {
    blocking(move || versions(&root(), &id)).await?
}

#[tauri::command]
pub async fn note_version_text(id: String, ms: i64) -> Result<String, String> {
    blocking(move || version_text(&root(), &id, ms)).await?
}

/// A web link in a note, opened in the default browser on the user's click
/// (a note never loads anything by itself). Only http(s) and mailto.
#[tauri::command]
pub fn note_open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let u = url.trim();
    let ok = ["http://", "https://", "mailto:"].iter().any(|p| u.len() > p.len() && u[..p.len()].eq_ignore_ascii_case(p));
    if !ok || u.len() > 2000 || u.chars().any(|c| c.is_control()) {
        return Err("That link cannot be opened from a note.".into());
    }
    app.opener().open_url(u, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notes_stat(items: Vec<StatQ>) -> Result<Vec<StatA>, String> {
    blocking(move || items.iter().take(200).map(stat).collect()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-notes-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn ids_cannot_leave_the_folder() {
        assert!(clean_rel("../x").is_err());
        assert!(clean_rel("a/../../x").is_err());
        assert!(clean_rel("C:/x").is_err());
        assert_eq!(clean_rel("/a//b\\c/").unwrap(), "a/b/c");
        assert_eq!(clean_rel("").unwrap(), "");
    }

    #[test]
    fn names_are_safe() {
        assert_eq!(safe_name("a/b:c"), "a b c");
        assert_eq!(safe_name("   "), "Untitled");
        assert_eq!(safe_name("CON"), "CON_");
        assert_eq!(safe_name("Project plan"), "Project plan");
    }

    #[test]
    fn shape_counts_tasks_tags_and_skips_code() {
        let s = shape_of("# Plan\n\nSome words #valorant here\n- [ ] one\n- [x] two\n```lsclip\npath: C:\\a.mp4\n- [ ] not a task #nope\n```\n## Next\n");
        assert_eq!(s.title, "Plan");
        assert_eq!((s.done, s.total, s.clips), (1, 2, 1));
        assert_eq!(s.tags, vec!["valorant".to_string()]);
        assert!(s.preview.starts_with("Some words"));
        assert!(tags_in("# heading").is_empty());
        assert!(tags_in("issue #12 and #a1").contains(&"a1".to_string()));
        assert!(!tags_in("issue #12").contains(&"12".to_string()));
    }

    #[test]
    fn create_write_rename_move_list_and_history() {
        let r = tmp("crud");
        let id = create(&r, "Games/CS2", "Review: round 3", "# Review\nfirst\n").unwrap();
        assert_eq!(id, "Games/CS2/Review round 3");
        let f = read(&r, &id).unwrap();
        assert_eq!(f.text, "# Review\nfirst\n");
        // An edit made elsewhere since we read: the save is refused, nothing lost.
        let m = write(&r, &id, "# Review\nsecond\n", Some("{\"pinned\":true}"), Some(f.modified_ms), false).unwrap();
        std::fs::write(r.join("Games/CS2/Review round 3.lsnote").join(TEXT), "# Review\nfrom a sync tool\n").unwrap();
        let bumped = mtime_ms(&r.join("Games/CS2/Review round 3.lsnote").join(TEXT));
        if bumped != m {
            assert_eq!(write(&r, &id, "mine", None, Some(m), false), Err("CHANGED".into()));
        }
        assert!(write(&r, &id, "mine\n", None, Some(m), true).is_ok());
        // Versions: the first overwrite kept the text from before it.
        let v = versions(&r, &id).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(version_text(&r, &id, v[0].ms).unwrap(), "# Review\nfirst\n");
        let l = list(&r);
        assert_eq!(l.notes.len(), 1);
        assert!(l.folders.contains(&"Games".to_string()) && l.folders.contains(&"Games/CS2".to_string()));
        assert!(l.notes[0].pinned);
        assert_eq!(l.notes[0].folder, "Games/CS2");
        let id2 = rename(&r, &id, "Round 3").unwrap();
        assert_eq!(id2, "Games/CS2/Round 3");
        let id3 = move_to(&r, &id2, "").unwrap();
        assert_eq!(id3, "Round 3");
        assert_eq!(read(&r, &id3).unwrap().text, "mine\n");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn a_loose_markdown_file_is_a_note() {
        let r = tmp("loose");
        std::fs::write(r.join("Vault note.md"), "# Hello\n- [ ] a\n").unwrap();
        let l = list(&r);
        assert_eq!(l.notes.len(), 1);
        assert_eq!(l.notes[0].id, "Vault note.md");
        assert_eq!(l.notes[0].title, "Hello");
        write(&r, "Vault note.md", "# Hello\n- [x] a\n", None, None, false).unwrap();
        assert_eq!(read(&r, "Vault note.md").unwrap().text, "# Hello\n- [x] a\n");
        let a = asset_save(&r, "Vault note.md", "shot.png", b"png").unwrap();
        assert_eq!(a, "Vault note.assets/shot.png");
        let _ = std::fs::remove_dir_all(&r);
    }


    #[test]
    fn a_markdown_file_anywhere_opens_and_saves_in_place() {
        assert!(external_path("C:/Docs/readme.md").is_some());
        assert_eq!(external_path("C:\\Docs\\a.MARKDOWN").unwrap(), PathBuf::from("C:\\Docs\\a.MARKDOWN"));
        assert!(external_path("//srv/share/a.md").is_some());
        assert!(external_path("Games/Valorant/Retake").is_none());
        assert!(external_path("Vault note.md").is_none());
        assert!(external_path("C:/Docs/../a.md").is_none());
        assert!(external_path("C:/Docs/a.txt").is_none());
        let r = tmp("external");
        let other = tmp("external-notes-root");
        let f = r.join("My readme.md");
        std::fs::write(&f, "# Hello\n").unwrap();
        let id = f.to_string_lossy().replace('\\', "/");
        let got = read(&other, &id).unwrap();
        assert_eq!(got.text, "# Hello\n");
        assert_eq!(got.dir, r.to_string_lossy());
        write(&other, &id, "# Hello\n- [x] done\n", None, Some(got.modified_ms), false).unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "# Hello\n- [x] done\n");
        // No `.bak` or sidecar litters the user's folder.
        let names: Vec<String> = std::fs::read_dir(&r).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec!["My readme.md".to_string()], "{names:?}");
        // A change from outside is noticed, never overwritten.
        std::fs::write(&f, "# changed elsewhere\n").unwrap();
        assert!(write(&other, &id, "mine", None, Some(1), false).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "# changed elsewhere\n");
        let _ = std::fs::remove_dir_all(&r);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn pictures_go_to_the_assets_folder_without_clashing() {
        let r = tmp("assets");
        let id = create(&r, "", "Pics", "").unwrap();
        let a = asset_save(&r, &id, "image.png", b"1").unwrap();
        let b = asset_save(&r, &id, "my shot.jpg", b"2").unwrap();
        let c = asset_save(&r, &id, "my shot.jpg", b"3").unwrap();
        assert!(a.starts_with("assets/pasted-"));
        assert_eq!(b, "assets/my shot.jpg");
        assert_eq!(c, "assets/my shot (2).jpg");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn search_finds_words_in_any_order_and_ranks_names_first() {
        let r = tmp("search");
        create(&r, "", "Aim drills", "warm up headshot flicks\n").unwrap();
        create(&r, "", "Headshot", "nothing about aim\n").unwrap();
        create(&r, "", "Other", "unrelated\n").unwrap();
        let h = search(&r, "headshot AIM", 10);
        assert_eq!(h.len(), 2);
        assert_eq!(h[0].name, "Headshot");
        assert!(search(&r, "zzz", 10).is_empty());
        assert!(search(&r, "  ", 10).is_empty());
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn append_creates_and_keeps_a_line_break() {
        let r = tmp("append");
        let id = append(&r, "Daily/2026-12-02", "# Day\n", "- 10:00 a line").unwrap();
        append(&r, &id, "", "- 10:05 another\n").unwrap();
        assert_eq!(read(&r, &id).unwrap().text, "# Day\n- 10:00 a line\n- 10:05 another\n");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn the_clip_block_is_plain_key_value_text() {
        let b = clip_block("D:\\Clips\\cs2\\a.mp4", "Ace on B", 28.04, 1234, 99);
        assert!(b.starts_with("```lsclip\npath: D:\\Clips\\cs2\\a.mp4\n"));
        assert!(b.contains("len: 28.0\n") && b.ends_with("```\n"));
    }

    #[test]
    fn stat_says_what_is_there() {
        let r = tmp("stat");
        let f = r.join("a.mp4");
        std::fs::write(&f, b"abc").unwrap();
        let a = stat(&StatQ { path: f.to_string_lossy().to_string(), file_id: None });
        assert!(a.exists && !a.dir && a.size == 3);
        let gone = stat(&StatQ { path: r.join("nope.mp4").to_string_lossy().to_string(), file_id: None });
        assert!(!gone.exists && gone.moved_to.is_none());
        let _ = std::fs::remove_dir_all(&r);
    }
}
