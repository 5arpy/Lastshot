//! File search for the Files tab: a parallel, streamed, cancellable name search
//! below one or more folders (folders and files), in Rust so the page never
//! waits for it.
//!
//! Query syntax (all case-insensitive, any number of words):
//! - `beach clip`         every word must be inside the name;
//! - `"red skin"`         a phrase (spaces kept);
//! - `-draft`             the word must not be in the name;
//! - `*.mp4`, `beach*.p?g` wildcards over the whole name;
//! - `ext:mp4,mkv`        only these extensions;
//! - `is:folder|file`     only folders, or only files;
//! - `size:>100mb`, `size:<1kb` (also the page's own `sz>:<bytes>` / `sz<:<bytes>`);
//! - `mt>:<ms>`, `mt<:<ms>`  modified after / before (the page turns `date:7d`,
//!   `date:today` into these, since it knows the local day).
//!
//! [`Query::score`] ranks a hit (exact name, start, word start, inside; media
//! and recent files up, deep paths down); the whole-PC index uses it.
//!
//! Results come in batches as `lastshot://fs-search` events (`{ id, items,
//! scanned, done }`), shallow folders first, so the first hits show at once.
//! A new search or `fs_search_cancel` stops the old one within a folder or two.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::explorer_fs::{entry_of, FsEntry};

pub const EVT_SEARCH: &str = "lastshot://fs-search";
const MAX_DEPTH: u32 = 40;

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Kind {
    #[default]
    Any,
    File,
    Folder,
}

#[derive(Debug, Clone, Default)]
pub struct Query {
    words: Vec<String>,
    not: Vec<String>,
    globs: Vec<Vec<char>>,
    exts: Vec<String>,
    kind: Kind,
    min_size: Option<u64>,
    max_size: Option<u64>,
    after_ms: Option<i64>,
    before_ms: Option<i64>,
}

/// `100mb`, `1.5 GB`, `20k`, `512` (bytes) → bytes.
pub fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim().to_ascii_lowercase();
    let cut = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let n: f64 = s[..cut].parse().ok()?;
    let mult: f64 = match s[cut..].trim().trim_end_matches('b') {
        "" => 1.0,
        "k" | "ki" => 1024.0,
        "m" | "mi" => 1024.0 * 1024.0,
        "g" | "gi" => 1024.0 * 1024.0 * 1024.0,
        "t" | "ti" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((n * mult) as u64)
}

/// Explorer's size words (`size:large`) as a byte range.
fn size_word(w: &str) -> Option<(Option<u64>, Option<u64>)> {
    const K: u64 = 1024;
    Some(match w {
        "empty" => (None, Some(0)),
        "tiny" => (None, Some(16 * K)),
        "small" => (None, Some(K * K)),
        "medium" => (Some(K * K), Some(128 * K * K)),
        "large" => (Some(128 * K * K), Some(K * K * K)),
        "huge" => (Some(K * K * K), Some(4 * K * K * K)),
        "gigantic" => (Some(4 * K * K * K), None),
        _ => return None,
    })
}

/// File kinds worth a lift in the ranking (Lastshot is about these).
pub fn is_media_ext(ext: &str) -> bool {
    matches!(
        ext,
        "mp4" | "mkv" | "mov" | "webm" | "avi" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "mp3" | "wav" | "flac" | "ogg" | "m4a" | "lsproj"
    )
}

fn tokens(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in q.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn parse_query(q: &str) -> Query {
    let mut out = Query::default();
    for t in tokens(q) {
        let l = t.to_lowercase();
        if let Some(v) = l.strip_prefix("ext:").or_else(|| l.strip_prefix("type:")) {
            for e in v.split([',', ';', '|']) {
                let e = e.trim().trim_start_matches(['.', '*']);
                if !e.is_empty() {
                    out.exts.push(e.to_string());
                }
            }
        } else if let Some(v) = l.strip_prefix("is:").or_else(|| l.strip_prefix("kind:")) {
            match v {
                "folder" | "folders" | "dir" | "directory" => out.kind = Kind::Folder,
                "file" | "files" => out.kind = Kind::File,
                _ => {}
            }
        } else if let Some(v) = l.strip_prefix("sz>:") {
            out.min_size = v.parse().ok();
        } else if let Some(v) = l.strip_prefix("sz<:") {
            out.max_size = v.parse().ok();
        } else if let Some(v) = l.strip_prefix("mt>:") {
            out.after_ms = v.parse().ok();
        } else if let Some(v) = l.strip_prefix("mt<:") {
            out.before_ms = v.parse().ok();
        } else if let Some(v) = l.strip_prefix("size:") {
            if let Some((lo, hi)) = size_word(v) {
                out.min_size = lo;
                out.max_size = hi;
            } else if let Some(n) = v.strip_prefix(">=").or_else(|| v.strip_prefix('>')).and_then(parse_size) {
                out.min_size = Some(n);
            } else if let Some(n) = v.strip_prefix("<=").or_else(|| v.strip_prefix('<')).and_then(parse_size) {
                out.max_size = Some(n);
            }
        } else if let Some(v) = l.strip_prefix("game:") {
            // Files on disk have no game: a clip's name starts with it.
            if !v.is_empty() {
                out.words.push(v.to_string());
            }
        } else if let Some(v) = l.strip_prefix('-').filter(|v| !v.is_empty()) {
            out.not.push(v.to_string());
        } else if l.contains('*') || l.contains('?') {
            out.globs.push(l.chars().collect());
        } else {
            out.words.push(l);
        }
    }
    out
}

impl Query {
    pub fn is_empty(&self) -> bool {
        self.words.is_empty()
            && self.globs.is_empty()
            && self.exts.is_empty()
            && self.kind == Kind::Any
            && self.min_size.is_none()
            && self.max_size.is_none()
            && self.after_ms.is_none()
            && self.before_ms.is_none()
    }

    /// This PC needs 2+ typed characters, or a filter (one letter matches half the disk).
    pub fn worth_a_pc_search(&self) -> bool {
        let words: usize = self.words.iter().map(|w| w.chars().count()).sum();
        let globs: usize = self.globs.iter().map(|g| g.iter().filter(|c| **c != '*' && **c != '?').count()).sum();
        words + globs >= 2 || !self.exts.is_empty() || self.has_size() || self.after_ms.is_some() || self.before_ms.is_some()
    }

    fn has_size(&self) -> bool {
        self.min_size.is_some() || self.max_size.is_some()
    }

    /// The name test plus the size and date filters (a size filter leaves folders out, like Explorer).
    pub fn matches_entry(&self, lower: &str, dir: bool, size: u64, modified_ms: i64) -> bool {
        if self.has_size() && (dir || self.min_size.is_some_and(|m| size < m) || self.max_size.is_some_and(|m| size > m)) {
            return false;
        }
        let dated = self.after_ms.is_some() || self.before_ms.is_some();
        // An unknown time (0) never passes a date filter (the page treats it the same way).
        if (dated && modified_ms <= 0) || self.after_ms.is_some_and(|t| modified_ms < t) || self.before_ms.is_some_and(|t| modified_ms >= t) {
            return false;
        }
        self.matches(lower, dir)
    }

    /// How good a hit is (higher first). `lower` is the lower-cased name, `depth`
    /// the number of folders above it, `now_ms` the clock.
    pub fn score(&self, lower: &str, dir: bool, depth: u32, modified_ms: i64, now_ms: i64) -> i32 {
        let (stem, ext) = match lower.rsplit_once('.') {
            Some((s, e)) if !dir && !s.is_empty() => (s, e),
            _ => (lower, ""),
        };
        let mut s: i32 = if self.words.is_empty() { 30 } else { 0 };
        for w in &self.words {
            s += if stem == w || lower == w {
                100
            } else if lower.starts_with(w.as_str()) {
                60
            } else if let Some(i) = lower.find(w.as_str()) {
                let before = lower[..i].chars().next_back();
                if before.is_some_and(|c| !c.is_alphanumeric()) {
                    40
                } else {
                    20
                }
            } else {
                0
            };
        }
        if is_media_ext(ext) {
            s += 8;
        }
        if dir {
            s += 4;
        }
        let age = now_ms.saturating_sub(modified_ms);
        const DAY: i64 = 86_400_000;
        s += if modified_ms <= 0 {
            0
        } else if age < 7 * DAY {
            10
        } else if age < 30 * DAY {
            5
        } else if age < 365 * DAY {
            2
        } else {
            0
        };
        s -= depth.min(12) as i32 * 2;
        s -= (lower.chars().count() / 16) as i32;
        s
    }

    /// `lower` is the lower-cased name.
    pub fn matches(&self, lower: &str, dir: bool) -> bool {
        match self.kind {
            Kind::File if dir => return false,
            Kind::Folder if !dir => return false,
            _ => {}
        }
        if !self.exts.is_empty() {
            if dir {
                return false;
            }
            let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
            if !self.exts.iter().any(|e| e == ext) {
                return false;
            }
        }
        if !self.words.iter().all(|w| lower.contains(w.as_str())) || self.not.iter().any(|w| lower.contains(w.as_str())) {
            return false;
        }
        if self.globs.is_empty() {
            return true;
        }
        let name: Vec<char> = lower.chars().collect();
        self.globs.iter().all(|g| glob(g, &name))
    }
}

/// `*` any run, `?` one character; the whole name.
fn glob(p: &[char], s: &[char]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while si < s.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == s[si]) {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = si;
            pi += 1;
        } else if let Some(st) = star {
            pi = st + 1;
            mark += 1;
            si = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// A folder link or junction (not looked into: it points somewhere else, maybe
/// back up). Cloud folders (OneDrive, Dropbox: a reparse point with a cloud
/// attribute) are real folders and are looked into.
#[cfg(windows)]
fn reparse(e: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata().map(|m| crate::pc_live::link_attrs(m.file_attributes())).unwrap_or(false)
}
#[cfg(not(windows))]
fn reparse(e: &std::fs::DirEntry) -> bool {
    e.file_type().map(|t| t.is_symlink()).unwrap_or(false)
}

pub(crate) fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase()
}

/// Roots that sit inside another root are dropped (their hits would repeat).
fn tidy_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let list: Vec<(String, &PathBuf)> = roots.iter().map(|r| (norm(r), r)).filter(|(n, _)| seen.insert(n.clone())).collect();
    list.iter()
        .filter(|(n, _)| !list.iter().any(|(o, _)| o != n && n.starts_with(&format!("{o}\\"))))
        .map(|(_, r)| (*r).clone())
        .collect()
}

pub struct Opts {
    pub limit: usize,
    pub hidden: bool,
    pub threads: usize,
    /// The whole-PC rules (This PC live search): background priority, Windows'
    /// own folder at a drive's top and system names left out, the inside of
    /// `node_modules` not looked into (the same rules as the index).
    pub pc: bool,
    /// Folders (as [`norm`] gives them) not looked into: already searched.
    pub skip: Vec<String>,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { limit: 5000, hidden: false, threads: 4, pc: false, skip: Vec::new() }
    }
}

type Emit<'a> = &'a (dyn Fn(Vec<FsEntry>, u64, bool) + Sync);

/// Walks `roots` breadth-first with several threads, calling `emit(batch,
/// scanned, done)`. Returns when everything was read, the limit was reached or
/// `cancel` was set (the last call has `done = true`).
pub fn walk(roots: &[PathBuf], q: &Query, o: &Opts, cancel: &AtomicBool, emit: Emit) {
    // Background priority once per thread (the live This PC search).
    thread_local!(static BG: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });
    let queue: Mutex<VecDeque<(PathBuf, u32)>> = Mutex::new(tidy_roots(roots).into_iter().map(|r| (r, 0)).collect());
    let active = AtomicUsize::new(0);
    let found = AtomicUsize::new(0);
    let scanned = AtomicU64::new(0);
    let pending: Mutex<(Vec<FsEntry>, Instant)> = Mutex::new((Vec::new(), Instant::now()));
    let flush = |force: bool| {
        let batch = {
            let mut g = pending.lock().unwrap();
            if g.0.is_empty() || (!force && g.0.len() < 40 && g.1.elapsed() < Duration::from_millis(70)) {
                return;
            }
            g.1 = Instant::now();
            std::mem::take(&mut g.0)
        };
        emit(batch, scanned.load(Ordering::Relaxed), false);
    };
    std::thread::scope(|s| {
        for _ in 0..o.threads.max(1) {
            s.spawn(|| loop {
                if o.pc && !BG.with(|b| b.replace(true)) {
                    crate::pc_live::background_thread();
                }
                if cancel.load(Ordering::Relaxed) || found.load(Ordering::Relaxed) >= o.limit {
                    break;
                }
                let job = {
                    let mut g = queue.lock().unwrap();
                    match g.pop_front() {
                        Some(j) => {
                            active.fetch_add(1, Ordering::SeqCst);
                            Some(j)
                        }
                        None if active.load(Ordering::SeqCst) == 0 => break,
                        None => None,
                    }
                };
                let Some((dir, depth)) = job else {
                    flush(false);
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                };
                if let Ok(rd) = std::fs::read_dir(&dir) {
                    for e in rd.flatten() {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let Some(x) = entry_of(&e) else { continue };
                        scanned.fetch_add(1, Ordering::Relaxed);
                        if x.hidden && !o.hidden {
                            continue;
                        }
                        if o.pc && (crate::pc_live::skip_name(&x.name) || (depth == 0 && x.dir && crate::pc_live::skip_top(&x.name))) {
                            continue;
                        }
                        let skipped = (o.pc && crate::pc_live::skip_inside(&x.name)) || (!o.skip.is_empty() && o.skip.contains(&norm(Path::new(&x.path))));
                        if x.dir && depth < MAX_DEPTH && !reparse(&e) && !skipped {
                            queue.lock().unwrap().push_back((PathBuf::from(&x.path), depth + 1));
                        }
                        if q.matches_entry(&x.name.to_lowercase(), x.dir, x.size, x.modified_ms) {
                            if found.fetch_add(1, Ordering::Relaxed) >= o.limit {
                                break;
                            }
                            pending.lock().unwrap().0.push(x);
                        }
                    }
                }
                active.fetch_sub(1, Ordering::SeqCst);
                flush(false);
            });
        }
    });
    flush(true);
    emit(Vec::new(), scanned.load(Ordering::Relaxed), true);
}

/// Everything at once (tests, and callers that want a plain list).
pub fn search_all(roots: &[PathBuf], query: &str, limit: usize) -> Vec<FsEntry> {
    let q = parse_query(query);
    if q.is_empty() {
        return Vec::new();
    }
    let out = Mutex::new(Vec::new());
    walk(roots, &q, &Opts { limit, ..Opts::default() }, &AtomicBool::new(false), &|b, _, _| out.lock().unwrap().extend(b));
    out.into_inner().unwrap()
}

#[derive(Serialize, Clone)]
struct Batch {
    id: u64,
    items: Vec<FsEntry>,
    scanned: u64,
    done: bool,
}

fn running() -> &'static Mutex<HashMap<u64, Arc<AtomicBool>>> {
    static R: OnceLock<Mutex<HashMap<u64, Arc<AtomicBool>>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Starts a streamed search and answers at once. Hits arrive as `EVT_SEARCH` events with this `id`.
#[tauri::command]
pub fn fs_search_start(app: AppHandle, id: u64, roots: Vec<String>, query: String, limit: Option<u32>, hidden: Option<bool>, pc: Option<bool>) {
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut r = running().lock().unwrap();
        // Keeps the table small if a page forgot to cancel.
        if r.len() > 64 {
            for f in r.values() {
                f.store(true, Ordering::Relaxed);
            }
            r.clear();
        }
        r.insert(id, flag.clone());
    }
    let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    let limit = limit.unwrap_or(5000).clamp(1, 50_000) as usize;
    let hidden = hidden.unwrap_or(false);
    std::thread::Builder::new()
        .name("fs-search".into())
        .spawn(move || {
            let q = parse_query(&query);
            let pc = pc.unwrap_or(false);
            if q.is_empty() || (pc && !q.worth_a_pc_search()) {
                let _ = app.emit(EVT_SEARCH, Batch { id, items: Vec::new(), scanned: 0, done: true });
            } else if pc {
                // This PC without the index: your own folders first, then every chosen drive.
                let phases = crate::pc_live::live_phases(&app);
                crate::pc_live::live_search(&phases, &q, limit, &flag, &|items, scanned, done| {
                    let _ = app.emit(EVT_SEARCH, Batch { id, items, scanned, done });
                });
            } else {
                let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 4);
                walk(&roots, &q, &Opts { limit, hidden, threads, ..Opts::default() }, &flag, &|items, scanned, done| {
                    let _ = app.emit(EVT_SEARCH, Batch { id, items, scanned, done });
                });
            }
            running().lock().unwrap().remove(&id);
        })
        .ok();
}

#[tauri::command]
pub fn fs_search_cancel(id: u64) {
    if let Some(f) = running().lock().unwrap().remove(&id) {
        f.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-fssearch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for f in [
            "Holiday Videos/2024 Beach/sunset beach.mp4",
            "Holiday Videos/beach_clip.mp4",
            "Projects/Notes/todo list.txt",
            "Projects/Game Mods/skins/red_skin.png",
            "Projects/Game Mods/skins/blue_skin.PNG",
            "top level.png",
        ] {
            let p = d.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "x").unwrap();
        }
        d
    }

    fn names(r: &[FsEntry]) -> Vec<String> {
        let mut v: Vec<String> = r.iter().map(|e| e.name.clone()).collect();
        v.sort();
        v
    }

    #[test]
    fn finds_folders_and_files_by_partial_name_in_any_case() {
        let d = tree("a");
        let s = |q: &str| names(&search_all(std::slice::from_ref(&d), q, 100));
        assert_eq!(s("BEACH"), ["2024 Beach", "beach_clip.mp4", "sunset beach.mp4"]);
        assert!(s("game skin").is_empty(), "every word must be in one name");
        assert_eq!(s("\"todo list\""), ["todo list.txt"]);
        assert_eq!(s("skins"), ["skins"]);
        assert_eq!(s("sun beach"), ["sunset beach.mp4"]);
    }

    #[test]
    fn wildcards_extensions_kinds_and_exclusions() {
        let d = tree("b");
        let s = |q: &str| names(&search_all(std::slice::from_ref(&d), q, 100));
        assert_eq!(s("*.mp4"), ["beach_clip.mp4", "sunset beach.mp4"]);
        assert_eq!(s("ext:png"), ["blue_skin.PNG", "red_skin.png", "top level.png"]);
        assert_eq!(s("ext:png,txt skin"), ["blue_skin.PNG", "red_skin.png"]);
        assert_eq!(s("is:folder"), ["2024 Beach", "Game Mods", "Holiday Videos", "Notes", "Projects", "skins"]);
        assert_eq!(s("beach -sunset is:file"), ["beach_clip.mp4"]);
        assert_eq!(s("r?d_skin.*"), ["red_skin.png"]);
        assert!(s("   ").is_empty());
    }

    #[test]
    fn limit_and_cancel() {
        let d = tree("c");
        assert_eq!(search_all(std::slice::from_ref(&d), "e", 2).len(), 2);
        let stop = AtomicBool::new(true);
        let n = Mutex::new(0usize);
        walk(std::slice::from_ref(&d), &parse_query("e"), &Opts { limit: 100, threads: 2, ..Opts::default() }, &stop, &|b, _, _| *n.lock().unwrap() += b.len());
        assert_eq!(*n.lock().unwrap(), 0);
    }

    #[test]
    fn size_and_date_filters() {
        let q = parse_query("clip size:>1mb");
        assert!(q.matches_entry("clip.mp4", false, 2 << 20, 0));
        assert!(!q.matches_entry("clip.mp4", false, 1000, 0));
        assert!(!q.matches_entry("clip", true, 0, 0), "a size filter leaves folders out");
        let q = parse_query("size:large");
        assert!(q.matches_entry("a.bin", false, 200 << 20, 0));
        assert!(!q.matches_entry("a.bin", false, 2 << 30, 0));
        let q = parse_query("x mt>:1000 mt<:2000");
        assert!(q.matches_entry("x.txt", false, 0, 1500));
        assert!(!q.matches_entry("x.txt", false, 0, 999));
        assert!(!q.matches_entry("x.txt", false, 0, 2000));
        assert!(!parse_query("sz>:5").is_empty(), "a filter alone is a search");
        assert_eq!(parse_size("1.5 GB"), Some(1_610_612_736));
        assert_eq!(parse_size("20k"), Some(20_480));
        assert_eq!(parse_size("nope"), None);
        assert!(parse_query("game:valorant").matches("valorant 2026-11-30.mp4", false));
    }

    #[test]
    fn ranking_prefers_exact_then_start_then_word_start() {
        let q = parse_query("beach");
        let now = 1_000_000_000_000;
        let s = |n: &str, depth| q.score(n, false, depth, 0, now);
        assert!(s("beach.mp4", 3) > s("beach day.mp4", 3));
        assert!(s("beach day.txt", 3) > s("sunny beach.txt", 3));
        assert!(s("sunny beach.txt", 3) > s("sunnybeach.txt", 3));
        assert!(s("beach.txt", 1) > s("beach.txt", 9), "shallow first");
        assert!(q.score("beach.txt", false, 3, now - 1000, now) > q.score("beach.txt", false, 3, 1, now), "recent first");
    }

    #[test]
    fn overlapping_roots_do_not_repeat_hits() {
        let d = tree("d");
        let inner = d.join("Projects");
        assert_eq!(search_all(&[d.clone(), inner], "skin", 100).len(), 3);
    }

    /// `cargo test --lib big_tree -- --ignored --nocapture`: 100k files, how fast hits come.
    #[test]
    #[ignore]
    fn big_tree_speed() {
        let d = std::env::temp_dir().join(format!("lastshot-fssearch-big-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for a in 0..100 {
            for b in 0..10 {
                let dir = d.join(format!("group {a}")).join(format!("set {b}"));
                std::fs::create_dir_all(&dir).unwrap();
                for f in 0..100 {
                    std::fs::write(dir.join(format!("file_{a}_{b}_{f}.dat")), "").unwrap();
                }
            }
        }
        std::fs::write(d.join("group 99").join("set 9").join("needle target.mp4"), "").unwrap();
        let t0 = Instant::now();
        let first = Mutex::new(None::<Duration>);
        let n = Mutex::new(0usize);
        walk(std::slice::from_ref(&d), &parse_query("needle"), &Opts::default(), &AtomicBool::new(false), &|b, _, _| {
            if !b.is_empty() {
                first.lock().unwrap().get_or_insert(t0.elapsed());
                *n.lock().unwrap() += b.len();
            }
        });
        println!("100k files: first hit {:?}, finished {:?}, hits {}", first.lock().unwrap(), t0.elapsed(), n.lock().unwrap());
        let t1 = Instant::now();
        let all = search_all(std::slice::from_ref(&d), "file_5_", 5000);
        println!("many hits (cap 5000): {} in {:?}", all.len(), t1.elapsed());
        let _ = std::fs::remove_dir_all(&d);
        assert_eq!(*n.lock().unwrap(), 1);
    }
}
