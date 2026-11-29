//! The live library: one list of clips in memory, kept current by our own
//! saves and file actions (they know their paths, so nothing waits) and by a
//! folder watch for changes made elsewhere (File Explorer, OBS, a sync app),
//! and sent to every window as small deltas on `lastshot://library-delta`.
//!
//! - A window asks once for the whole list (`get_library`), then applies the
//!   deltas whose `seq` is newer. No window ever re-scans the library for a
//!   file action again.
//! - The watch uses `ReadDirectoryChangesW`, so it knows which file changed
//!   and how (added, removed, renamed, written). Only the changed paths are
//!   read; a clip is probed only when it is new or its size changed.
//! - A clip another program still writes (a recording) is listed at once as
//!   `writing` and followed every 2 s until it is done.
//! - Cheap while a game runs: the work thread runs in Windows' background
//!   mode (low CPU and disk priority), nothing polls, and a batch of changes
//!   is one event. One quiet consistency scan every 5 minutes catches
//!   anything a watch could have missed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::clipmeta::ClipMetaStore;
use crate::commands::AppState;
use crate::media::library::{self, ClipMetadata, ProbeCache, ProbeResult};

/// Sent to every window when the library or a watched folder changed.
pub const EVT_LIBRARY_DELTA: &str = "lastshot://library-delta";

/// A batch is sent once changes have been quiet this long...
const QUIET: Duration = Duration::from_millis(150);
/// ...or this long after its first change (a long copy still shows progress).
const MAX_WAIT: Duration = Duration::from_millis(1000);
/// A clip being written is looked at again this often (is it done?)...
const WRITING_EVERY: Duration = Duration::from_secs(2);
/// ...and its growing size is told this often.
const WRITING_TELL: Duration = Duration::from_secs(5);
/// The library folders (Settings) are compared this often.
const ROOTS_EVERY: Duration = Duration::from_secs(2);
/// The quiet consistency scan.
const CHECK_EVERY: Duration = Duration::from_secs(300);
/// Folders that cannot be watched (some network drives) are scanned this often.
const POLL_EVERY: Duration = Duration::from_secs(30);
const CACHE_SAVE_EVERY: Duration = Duration::from_secs(10);
/// More changes than this in one batch (a big copy): one scan instead.
const BIG_BATCH: usize = 400;
/// At most this many folders are named in one delta.
const MAX_DIRS: usize = 200;
/// A shown folder whose files only grew is named at most this often.
const DIR_TELL: Duration = Duration::from_secs(5);
/// A clip that left and one that arrived with the same name and size this
/// close together are one move (stars and tags follow).
const PAIR_FOR: Duration = Duration::from_secs(60);
/// At most one whole scan this often for the watch's sake (overflows, big
/// copies, lost folders); our own requests are never put off.
const SCAN_GAP: Duration = Duration::from_secs(10);
/// Shown folders that cannot be watched are read again this often.
const DIRS_POLL_EVERY: Duration = Duration::from_secs(10);
/// A gap this long in the work thread's clock means the PC slept.
const WAKE_GAP: Duration = Duration::from_secs(30);

/// A clip that got a new path (renamed or moved), with its entry there.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Renamed {
    pub from: String,
    pub clip: ClipMetadata,
}

/// What changed, for every window. Clips are full entries (with stars and
/// tags); `dirs` names every folder whose contents changed (any kind of
/// file), so a folder view or a playlist reads just that folder again.
#[derive(Debug, Clone, Default, Serialize)]
pub struct LibraryDelta {
    pub seq: u64,
    pub added: Vec<ClipMetadata>,
    pub changed: Vec<ClipMetadata>,
    pub removed: Vec<String>,
    pub renamed: Vec<Renamed>,
    pub dirs: Vec<String>,
    /// A folder was made, removed or renamed (the folder tree changed).
    pub folders: bool,
    /// A screenshot was added, removed or renamed.
    pub shots: bool,
    /// The list changed too much to describe: read it again.
    pub reset: bool,
    /// Folders whose files only grew (named at most every `DIR_TELL`).
    #[serde(skip)]
    soft: Vec<String>,
}

impl LibraryDelta {
    fn has_clips(&self) -> bool {
        !(self.added.is_empty() && self.changed.is_empty() && self.removed.is_empty() && self.renamed.is_empty())
    }
    fn is_empty(&self) -> bool {
        !self.has_clips() && self.dirs.is_empty() && !self.folders && !self.shots && !self.reset
    }
    fn dir(&mut self, p: Option<&Path>) {
        if let Some(p) = p {
            let s = p.to_string_lossy().to_string();
            if !s.is_empty() {
                self.dirs.push(s);
            }
        }
    }
    fn soft_dir(&mut self, p: Option<&Path>) {
        if let Some(p) = p {
            let s = p.to_string_lossy().to_string();
            if !s.is_empty() {
                self.soft.push(s);
            }
        }
    }
    /// Each folder once, at most `MAX_DIRS`.
    fn tidy(&mut self) {
        let mut seen = HashSet::new();
        self.dirs.retain(|d| seen.insert(norm(Path::new(d))));
        self.dirs.truncate(MAX_DIRS);
    }
}

/// The whole list, with the `seq` of the last delta it includes.
#[derive(Debug, Clone, Serialize)]
pub struct LibrarySnapshot {
    pub seq: u64,
    pub clips: Vec<ClipMetadata>,
}

/// The key of a path: one spelling for every way of writing it (case,
/// slashes, a trailing slash, the `\\?\` long-path prefix).
pub(crate) fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\");
    let s = match (s.strip_prefix(r"\\?\UNC\"), s.strip_prefix(r"\\?\")) {
        (Some(rest), _) => format!(r"\\{rest}"),
        (None, Some(rest)) => rest.to_string(),
        _ => s,
    };
    s.trim_end_matches('\\').to_ascii_lowercase()
}

fn within(p: &Path, root: &Path) -> bool {
    let (s, r) = (norm(p), norm(root));
    !r.is_empty() && (s == r || s.starts_with(&format!("{r}\\")))
}

// ---------------------------------------------------------------------------
// Where clips live
// ---------------------------------------------------------------------------

/// The library's folders: the save folder, the linked folders (and the
/// recordings folder), and the screenshots folder (watched, not clips).
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Roots {
    pub save: PathBuf,
    pub extra: Vec<PathBuf>,
    pub shots: PathBuf,
}

impl Roots {
    fn read(state: &AppState) -> Self {
        let s = state.settings.read();
        Roots { save: PathBuf::from(&s.output_dir), extra: s.scan_folders(), shots: s.screenshots_dir() }
    }

    fn sig(&self) -> String {
        std::iter::once(&self.save).chain(self.extra.iter()).map(|p| norm(p)).collect::<Vec<_>>().join("|")
    }

    /// The root a clip file at `p` is listed under (the save folder first,
    /// like the scan) and its label (`None` for the save folder), if it is
    /// in the library at all (inside a root, at most `SCAN_DEPTH` folders down).
    fn locate(&self, p: &Path) -> Option<(&Path, Option<String>)> {
        let key = norm(p);
        let all = std::iter::once((&self.save, None)).chain(self.extra.iter().map(|r| (r, Some(r.to_string_lossy().to_string()))));
        for (r, label) in all {
            let rk = norm(r);
            if rk.is_empty() {
                continue;
            }
            if let Some(rest) = key.strip_prefix(&format!("{rk}\\")) {
                if rest.matches('\\').count() as u32 <= library::SCAN_DEPTH {
                    return Some((r.as_path(), label));
                }
            }
        }
        None
    }

    fn in_shots(&self, p: &Path) -> bool {
        within(p, &self.shots)
    }

    /// Whether a folder at `p` is one the Folders list shows (inside a
    /// library root, as deep as the scan goes).
    fn lists_folder(&self, p: &Path) -> bool {
        self.locate(&p.join("_")).is_some()
    }

    /// Folders to watch with their subfolders, and whether a lost event
    /// there means a library re-scan (true) or just "read the folder again".
    fn watched(&self) -> Vec<(PathBuf, bool)> {
        let mut all: Vec<PathBuf> = std::iter::once(self.save.clone()).chain(self.extra.iter().cloned()).collect();
        all.push(self.shots.clone());
        crate::library_ops::watch_roots(&all)
            .into_iter()
            .map(|p| {
                let lib = std::iter::once(&self.save).chain(self.extra.iter()).any(|r| within(r, &p) || within(&p, r));
                (p, lib)
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Added,
    Removed,
    Modified,
    /// Our own code made or changed it (treated like Added).
    Touched,
    /// The 2 s look at a clip being written (like Touched, but its folder is
    /// told at most every `DIR_TELL`).
    Recheck,
}

/// A name that looks like a folder's (for a path that is gone and can no
/// longer be asked): no extension, or one no file type has ("Season 1.5",
/// "v2.0", "My.Best Clips").
fn looks_like_dir(p: &Path) -> bool {
    match p.extension().and_then(|e| e.to_str()) {
        None => true,
        Some(e) => e.is_empty() || e.len() > 5 || e.chars().all(|c| c.is_ascii_digit()) || e.chars().any(|c| !c.is_ascii_alphanumeric()),
    }
}

#[derive(Default)]
pub(crate) struct Index {
    ready: bool,
    sig: String,
    seq: u64,
    clips: HashMap<String, ClipMetadata>,
    /// When each clip being written last told its size.
    writing_told: HashMap<String, Instant>,
    /// Clips that left lately, and clips that arrived lately: File Explorer
    /// moves to another drive as a copy and a delete seconds apart, so the
    /// two are paired for `PAIR_FOR` (stars and tags follow).
    left: Vec<(Instant, ClipMetadata)>,
    arrived: Vec<(Instant, String)>,
    /// When each shown folder was last named in a delta, and folders whose
    /// size-only change waits for its turn.
    told: HashMap<String, Instant>,
    soft_due: HashMap<String, String>,
}

/// What the disk says, read once per batch before the index is locked, so a
/// slow drive or a slow probe never holds up a window asking for the list.
/// Owns the probe cache while a batch or a scan runs.
pub(crate) struct Io {
    cache: ProbeCache,
    dirty: bool,
    stat: HashMap<String, Option<std::fs::Metadata>>,
    /// Entries without stars (those are put on under the lock).
    entry: HashMap<String, ClipMetadata>,
    list: HashMap<String, Vec<(PathBuf, bool)>>,
}

impl Io {
    fn new(cache: ProbeCache) -> Io {
        Io { cache, dirty: false, stat: HashMap::new(), entry: HashMap::new(), list: HashMap::new() }
    }

    fn stat(&mut self, p: &Path) -> Option<std::fs::Metadata> {
        self.stat.entry(norm(p)).or_insert_with(|| std::fs::metadata(p).ok()).clone()
    }

    /// A folder's files and folders (`true` = folder).
    fn list(&mut self, dir: &Path) -> Vec<(PathBuf, bool)> {
        let k = norm(dir);
        if let Some(v) = self.list.get(&k) {
            return v.clone();
        }
        let mut v = Vec::new();
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let Ok(t) = e.file_type() else { continue };
                let p = e.path();
                if t.is_dir() {
                    v.push((p, true));
                } else if t.is_file() {
                    if let Ok(m) = e.metadata() {
                        self.stat.insert(norm(&p), Some(m));
                    }
                    v.push((p, false));
                }
            }
        }
        self.list.insert(k, v.clone());
        v
    }

    /// The entry for a clip file of the library at `p` (no stars), probed at
    /// most once per batch.
    fn entry(&mut self, roots: &Roots, p: &Path, m: &std::fs::Metadata, known: Option<&ProbeResult>) -> Option<ClipMetadata> {
        if !library::is_clip_file(p) || crate::media::shrink::is_pending_output(p) {
            return None;
        }
        let (root, label) = roots.locate(p)?;
        let k = norm(p);
        if known.is_none() {
            if let Some(c) = self.entry.get(&k) {
                return Some(c.clone());
            }
        }
        let mut c = library::clip_entry(root, p, m, &mut self.cache, &mut self.dirty, known);
        c.folder = label;
        if known.is_none() {
            self.entry.insert(k, c.clone());
        }
        Some(c)
    }

    /// Reads ahead what a batch will look at (`writing`: clips being written,
    /// which their own 2 s look follows).
    fn prefetch(&mut self, roots: &Roots, ops: &[Op], writing: &HashSet<String>) {
        for op in ops {
            match op {
                Op::Path(p, kind) => {
                    if *kind == Kind::Modified && writing.contains(&norm(p)) {
                        continue;
                    }
                    self.look(roots, p, *kind != Kind::Modified);
                }
                Op::Rename(from, to, _) => {
                    self.stat(from);
                    self.look(roots, to, true);
                }
                Op::Saved(c) => {
                    self.stat(Path::new(&c.path));
                }
                Op::Meta(_) | Op::Dirs(_) => {}
            }
        }
    }

    fn look(&mut self, roots: &Roots, p: &Path, deep: bool) {
        match self.stat(p) {
            Some(m) if m.is_dir() => {
                if deep && roots.lists_folder(p) {
                    self.tree(roots, p, 0);
                }
            }
            Some(m) => {
                let _ = self.entry(roots, p, &m, None);
            }
            None => {}
        }
    }

    fn tree(&mut self, roots: &Roots, dir: &Path, depth: u32) {
        if depth > library::SCAN_DEPTH {
            return;
        }
        for (p, is_dir) in self.list(dir) {
            if is_dir {
                self.tree(roots, &p, depth + 1);
            } else if let Some(m) = self.stat(&p) {
                let _ = self.entry(roots, &p, &m, None);
            }
        }
    }
}

struct Ctx<'a> {
    roots: &'a Roots,
    meta: &'a mut ClipMetaStore,
    io: &'a mut Io,
}

impl Ctx<'_> {
    /// The library entry (with its stars) for a clip file at `p`, or `None`
    /// when it is not a clip of the library (another kind of file, outside,
    /// too deep).
    fn entry_for(&mut self, p: &Path, m: &std::fs::Metadata, known: Option<&ProbeResult>) -> Option<ClipMetadata> {
        let mut c = self.io.entry(self.roots, p, m, known)?;
        self.meta.apply(&mut c);
        Some(c)
    }
}

impl Index {
    fn put(&mut self, c: ClipMetadata, d: &mut LibraryDelta) {
        let k = norm(Path::new(&c.path));
        match self.clips.get(&k) {
            None => d.added.push(c.clone()),
            Some(old) if *old != c => d.changed.push(c.clone()),
            Some(_) => return,
        }
        self.clips.insert(k, c);
    }

    fn drop_key(&mut self, ctx: &mut Ctx, k: &str, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        if let Some(old) = self.clips.remove(k) {
            ctx.io.dirty |= ctx.io.cache.forget(&old.path);
            self.writing_told.remove(k);
            d.removed.push(old.path.clone());
            gone.push(old);
        }
    }

    /// One path that changed on disk, or that our own code touched. Reads
    /// what is there now, so the same path twice is harmless.
    fn apply_path(&mut self, ctx: &mut Ctx, p: &Path, kind: Kind, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        let k = norm(p);
        // A name that came or went changes the folder's listing at once; a
        // file that only grew changes it now and then.
        if matches!(kind, Kind::Modified | Kind::Recheck) {
            d.soft_dir(p.parent());
        } else {
            d.dir(p.parent());
        }
        match ctx.io.stat(p) {
            Some(m) if m.is_dir() => {
                if kind == Kind::Modified {
                    return; // its files report themselves
                }
                d.dir(Some(p));
                d.folders |= ctx.roots.lists_folder(p);
                if ctx.roots.in_shots(p) {
                    d.shots = true;
                }
                // A folder moved or copied in: its clips come with it.
                if ctx.roots.lists_folder(p) {
                    self.add_tree(ctx, p, 0, d);
                }
            }
            Some(m) => {
                if ctx.roots.in_shots(p) && crate::tray_recent::is_picture(p) {
                    d.shots = true;
                }
                if kind == Kind::Modified && self.clips.get(&k).is_some_and(|c| c.writing) {
                    return; // the writing check follows it
                }
                match ctx.entry_for(p, &m, None) {
                    Some(c) if c.writing && self.clips.get(&k).is_some_and(|o| o.writing) => {
                        // Still being written: its size so far, now and then.
                        if self.writing_told.get(&k).is_some_and(|t| t.elapsed() < WRITING_TELL) {
                            return;
                        }
                        self.writing_told.insert(k, Instant::now());
                        self.put(c, d);
                    }
                    Some(c) => {
                        if c.writing {
                            self.writing_told.insert(k.clone(), Instant::now());
                        } else {
                            self.writing_told.remove(&k);
                        }
                        self.put(c, d);
                    }
                    None => self.drop_key(ctx, &k, d, gone),
                }
            }
            None => {
                let maybe_dir = looks_like_dir(p);
                if ctx.roots.in_shots(p) && (maybe_dir || crate::tray_recent::is_picture(p)) {
                    d.shots = true;
                }
                self.drop_key(ctx, &k, d, gone);
                let pre = format!("{k}\\");
                let under: Vec<String> = self.clips.keys().filter(|x| x.starts_with(&pre)).cloned().collect();
                if !under.is_empty() || (maybe_dir && ctx.roots.lists_folder(p)) {
                    d.folders = true;
                }
                for x in under {
                    self.drop_key(ctx, &x, d, gone);
                }
            }
        }
    }

    /// The clips in a folder that appeared (as deep as the scan goes).
    fn add_tree(&mut self, ctx: &mut Ctx, dir: &Path, depth: u32, d: &mut LibraryDelta) {
        if depth > library::SCAN_DEPTH || self.clips.len() > 200_000 {
            return;
        }
        for (p, is_dir) in ctx.io.list(dir) {
            if is_dir {
                self.add_tree(ctx, &p, depth + 1, d);
            } else if library::is_clip_file(&p) {
                if let Some(m) = ctx.io.stat(&p) {
                    if let Some(c) = ctx.entry_for(&p, &m, None) {
                        self.put(c, d);
                    }
                }
            }
        }
    }

    /// A file or folder got a new path. `migrate`: move its stars and tags
    /// too (our own rename and move commands have done that already).
    fn apply_rename(&mut self, ctx: &mut Ctx, from: &Path, to: &Path, migrate: bool, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        let fk = norm(from);
        let to_s = to.to_string_lossy().to_string();
        d.dir(from.parent());
        d.dir(to.parent());
        if let Some(old) = self.clips.remove(&fk) {
            if migrate {
                ctx.meta.migrate(&old.path, &to_s).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
            }
            ctx.io.dirty |= ctx.io.cache.rename(&old.path, &to_s);
            self.settle_renamed(ctx, old, to, d, gone);
            return;
        }
        let pre = format!("{fk}\\");
        let under: Vec<String> = self.clips.keys().filter(|x| x.starts_with(&pre)).cloned().collect();
        if !under.is_empty() {
            d.folders = true;
            d.dir(Some(from));
            d.dir(Some(to));
            if migrate {
                ctx.meta.migrate_prefix(&from.to_string_lossy(), &to_s).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
            }
            for k in under {
                let Some(old) = self.clips.remove(&k) else { continue };
                let rest = old.path.get(pre.len()..).unwrap_or_default().to_string();
                let new = to.join(&rest);
                ctx.io.dirty |= ctx.io.cache.rename(&old.path, &new.to_string_lossy());
                self.settle_renamed(ctx, old, &new, d, gone);
            }
            return;
        }
        // Not a clip or a folder with clips: a plain change at both places.
        self.apply_path(ctx, from, Kind::Removed, d, gone);
        self.apply_path(ctx, to, Kind::Added, d, gone);
    }

    fn settle_renamed(&mut self, ctx: &mut Ctx, old: ClipMetadata, to: &Path, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        let entry = ctx.io.stat(to).filter(|m| m.is_file()).and_then(|m| ctx.entry_for(to, &m, None));
        match entry {
            Some(c) => {
                self.clips.insert(norm(to), c.clone());
                d.renamed.push(Renamed { from: old.path, clip: c });
            }
            None => {
                // Renamed to another kind of file, or moved out of the library.
                d.removed.push(old.path.clone());
                gone.push(old);
            }
        }
    }

    /// A clip that left one place and arrived at another is a move: its
    /// stars and tags follow. In the same batch (File Explorer's delete +
    /// add) it is one `renamed`; a copy to another drive and its delete,
    /// seconds apart, pair within `PAIR_FOR` (the clip's stars come back
    /// as a change).
    fn pair_moves(&mut self, ctx: &mut Ctx, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        let same = |a: &ClipMetadata, g: &ClipMetadata| a.size_bytes == g.size_bytes && a.file_name.eq_ignore_ascii_case(&g.file_name) && a.path != g.path;
        let mut i = 0;
        while i < d.added.len() {
            let a = &d.added[i];
            let hit = (!a.writing).then(|| gone.iter().position(|g| same(a, g))).flatten();
            let Some(j) = hit else {
                i += 1;
                continue;
            };
            let g = gone.remove(j);
            d.removed.retain(|r| r != &g.path);
            let mut c = d.added.remove(i);
            ctx.meta.migrate(&g.path, &c.path).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
            ctx.meta.apply(&mut c);
            self.clips.insert(norm(Path::new(&c.path)), c.clone());
            d.renamed.push(Renamed { from: g.path, clip: c });
        }
        // Across batches.
        let now = Instant::now();
        self.left.retain(|(t, _)| now.duration_since(*t) < PAIR_FOR);
        let clips = &self.clips;
        self.arrived.retain(|(t, k)| now.duration_since(*t) < PAIR_FOR && clips.contains_key(k));
        let mut follow: Vec<(String, String)> = Vec::new();
        for c in d.added.iter().chain(d.changed.iter()).filter(|c| !c.writing) {
            if let Some(j) = self.left.iter().position(|(_, g)| same(c, g)) {
                let (_, g) = self.left.remove(j);
                follow.push((g.path, c.path.clone()));
            } else {
                self.arrived.push((now, norm(Path::new(&c.path))));
            }
        }
        for g in gone.drain(..) {
            let hit = self.arrived.iter().position(|(_, k)| self.clips.get(k).is_some_and(|a| same(a, &g)));
            match hit {
                Some(j) => {
                    let (_, k) = self.arrived.remove(j);
                    follow.push((g.path, self.clips[&k].path.clone()));
                }
                None => self.left.push((now, g)),
            }
        }
        let (nl, na) = (self.left.len().saturating_sub(200), self.arrived.len().saturating_sub(200));
        self.left.drain(..nl);
        self.arrived.drain(..na);
        for (from, to) in follow {
            ctx.meta.migrate(&from, &to).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
            let k = norm(Path::new(&to));
            let Some(old) = self.clips.get(&k) else { continue };
            let mut n = old.clone();
            ctx.meta.apply(&mut n);
            if n == *old {
                continue;
            }
            self.clips.insert(k, n.clone());
            let in_added = d.added.iter().position(|x| x.path == n.path);
            let in_changed = d.changed.iter().position(|x| x.path == n.path);
            match (in_added, in_changed) {
                (Some(i), _) => d.added[i] = n,
                (None, Some(i)) => d.changed[i] = n,
                _ => d.changed.push(n),
            }
        }
    }

    /// Stars, tags or markers changed for these clips.
    fn apply_meta(&mut self, ctx: &mut Ctx, paths: &[String], d: &mut LibraryDelta) {
        for p in paths {
            let k = norm(Path::new(p));
            if let Some(c) = self.clips.get(&k) {
                let mut n = c.clone();
                ctx.meta.apply(&mut n);
                self.put(n, d);
            }
        }
    }

    /// A fresh full list (scan): replaces the index and describes the change.
    fn replace_all(&mut self, ctx: &mut Ctx, clips: Vec<ClipMetadata>, d: &mut LibraryDelta, gone: &mut Vec<ClipMetadata>) {
        let mut new: HashMap<String, ClipMetadata> = HashMap::with_capacity(clips.len());
        for mut c in clips {
            ctx.meta.apply(&mut c);
            new.insert(norm(Path::new(&c.path)), c);
        }
        for (k, old) in &self.clips {
            match new.get(k) {
                None => {
                    d.removed.push(old.path.clone());
                    gone.push(old.clone());
                }
                Some(n) if n != old => d.changed.push(n.clone()),
                _ => {}
            }
        }
        for (k, n) in &new {
            if !self.clips.contains_key(k) {
                d.added.push(n.clone());
            }
        }
        self.clips = new;
    }

    fn sorted(&self) -> Vec<ClipMetadata> {
        let mut v: Vec<ClipMetadata> = self.clips.values().cloned().collect();
        v.sort_by(|a, b| b.created_unix_ms.cmp(&a.created_unix_ms).then_with(|| a.path.cmp(&b.path)));
        v
    }

    fn writing(&self) -> Vec<PathBuf> {
        self.clips.values().filter(|c| c.writing).map(|c| PathBuf::from(&c.path)).collect()
    }

    fn writing_keys(&self) -> HashSet<String> {
        self.clips.iter().filter(|(_, c)| c.writing).map(|(k, _)| k.clone()).collect()
    }
}

/// The recorder is still writing this clip (it must not be copied, dragged or
/// shared yet).
pub(crate) fn is_writing(path: &Path) -> bool {
    INDEX.lock().clips.get(&norm(path)).is_some_and(|c| c.writing)
}

static INDEX: LazyLock<Mutex<Index>> = LazyLock::new(|| Mutex::new(Index::default()));
/// The work lock: one batch or scan at a time, and the probe cache it uses
/// (loaded on first use). Order: WORK, then INDEX, then LEASES / clip_meta.
static WORK: Mutex<Option<ProbeCache>> = Mutex::new(None);
static CACHE_DIRTY: AtomicBool = AtomicBool::new(false);
static TX: Mutex<Option<Sender<Msg>>> = Mutex::new(None);
/// Folders each window shows right now (a folder view, a playlist): watched
/// too while they are open, without their subfolders.
static LEASES: LazyLock<Mutex<HashMap<String, Vec<PathBuf>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Library folders that could not be watched (scanned every `POLL_EVERY`).
static POLLED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
/// Shown folders that could not be watched (named every `DIRS_POLL_EVERY`,
/// so their window reads them again).
static POLL_DIRS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
/// A window asked for the list and the first scan failed: it is tried again.
static WANTED: AtomicBool = AtomicBool::new(false);
static LAST_SCAN: Mutex<Option<Instant>> = Mutex::new(None);
/// The PC woke up (or the watches should be opened again for another reason).
static REOPEN: AtomicBool = AtomicBool::new(false);

/// Sends a delta (numbered) to every window. Called with the index locked,
/// so the numbers and a snapshot's `seq` always agree.
fn emit(app: &AppHandle, ix: &mut Index, mut d: LibraryDelta) {
    let now = Instant::now();
    {
        let leases = LEASES.lock();
        let shown: HashSet<String> = leases.values().flatten().map(|p| norm(p)).collect();
        d.dirs.retain(|x| shown.contains(&norm(Path::new(x))));
        let named: HashSet<String> = d.dirs.iter().map(|x| norm(Path::new(x))).collect();
        for s in std::mem::take(&mut d.soft) {
            let k = norm(Path::new(&s));
            if !shown.contains(&k) || named.contains(&k) {
                continue;
            }
            if ix.told.get(&k).is_some_and(|t| now.duration_since(*t) < DIR_TELL) {
                ix.soft_due.insert(k, s);
            } else {
                d.dirs.push(s);
            }
        }
    }
    d.tidy();
    for x in &d.dirs {
        let k = norm(Path::new(x));
        ix.soft_due.remove(&k);
        ix.told.insert(k, now);
    }
    if d.is_empty() {
        return;
    }
    ix.seq += 1;
    d.seq = ix.seq;
    if d.has_clips() {
        log::debug!(
            "[lastshot] library: +{} ~{} -{} >{} ({} folders)",
            d.added.len(),
            d.changed.len(),
            d.removed.len(),
            d.renamed.len(),
            d.dirs.len()
        );
    }
    let _ = app.emit(EVT_LIBRARY_DELTA, &d);
}

/// Folders whose size-only change waited its turn (`DIR_TELL`).
fn tell_soft_due(app: &AppHandle) {
    let mut ix = INDEX.lock();
    let now = Instant::now();
    ix.told.retain(|_, t| now.duration_since(*t) < Duration::from_secs(60));
    if ix.soft_due.is_empty() {
        return;
    }
    let due: Vec<String> = ix
        .soft_due
        .iter()
        .filter(|(k, _)| !ix.told.get(*k).is_some_and(|t| now.duration_since(*t) < DIR_TELL))
        .map(|(_, v)| v.clone())
        .collect();
    if !due.is_empty() {
        emit(app, &mut ix, LibraryDelta { dirs: due, ..LibraryDelta::default() });
    }
}

/// Takes the probe cache for a batch or a scan.
fn io_take(work: &mut Option<ProbeCache>) -> Io {
    Io::new(work.take().unwrap_or_else(ProbeCache::load))
}

fn io_put(work: &mut Option<ProbeCache>, io: Io) {
    if io.dirty {
        CACHE_DIRTY.store(true, Ordering::Relaxed);
    }
    *work = Some(io.cache);
}

/// Scans the whole library into the index. The folders are read with only
/// the work lock held (a window asking for the list is never held up by a
/// slow drive); the index is locked just to swap the result in. With `tell`,
/// windows get what changed since the last scan.
fn full_scan(app: &AppHandle, io: &mut Io, roots: &Roots, tell: bool) -> Result<(), String> {
    *LAST_SCAN.lock() = Some(Instant::now());
    let (clips, dirty) = library::scan_library_with(&roots.save, &roots.extra, false, &mut io.cache).map_err(|e| e.to_string())?;
    io.dirty |= dirty;
    let state = app.state::<AppState>();
    let live: HashSet<String> = clips.iter().map(|c| c.path.clone()).collect();
    let candidates = {
        let mut ix = INDEX.lock();
        let mut meta = state.clip_meta.lock();
        let mut ctx = Ctx { roots, meta: &mut meta, io };
        let mut d = LibraryDelta::default();
        let mut gone = Vec::new();
        ix.replace_all(&mut ctx, clips, &mut d, &mut gone);
        if ix.ready {
            ix.pair_moves(&mut ctx, &mut d, &mut gone);
        }
        let candidates = ctx.meta.paths_not_in(&live);
        drop(meta);
        ix.sig = roots.sig();
        let was_ready = ix.ready;
        ix.ready = true;
        if tell && was_ready {
            emit(app, &mut ix, d);
        } else if WANTED.swap(false, Ordering::Relaxed) {
            // A window found no list earlier: it reads it now.
            emit(app, &mut ix, LibraryDelta { reset: true, ..LibraryDelta::default() });
        }
        candidates
    };
    // Stars and tags of clips that are gone are pruned here, never on a
    // single delete (Undo restores), and only after they stayed missing for
    // a day over two scans (see `clipmeta::settle`). The disk is read
    // outside the locks.
    let seen = crate::clipmeta::look(candidates);
    if let Err(e) = state.clip_meta.lock().settle(&live, &seen, crate::clipmeta::now_secs()) {
        log::error!("[lastshot] {e}");
    }
    Ok(())
}

/// A full scan now, under the work lock.
fn scan_now(app: &AppHandle) -> Result<(), String> {
    let roots = Roots::read(&app.state::<AppState>());
    let mut work = WORK.lock();
    let mut io = io_take(&mut work);
    let r = full_scan(app, &mut io, &roots, true);
    io_put(&mut work, io);
    r
}

/// The whole list for a window (the first open, or after a `reset`). Built
/// by one scan the first time; read from memory after that.
pub fn snapshot(app: &AppHandle, rescan: bool) -> Result<LibrarySnapshot, String> {
    let roots = Roots::read(&app.state::<AppState>());
    let current = |ix: &Index| ix.ready && ix.sig == roots.sig();
    if !rescan {
        let ix = INDEX.lock();
        if current(&*ix) {
            return Ok(LibrarySnapshot { seq: ix.seq, clips: ix.sorted() });
        }
    }
    let mut work = WORK.lock();
    if !rescan {
        // Another window's scan may have finished while this one waited.
        let ix = INDEX.lock();
        if current(&*ix) {
            return Ok(LibrarySnapshot { seq: ix.seq, clips: ix.sorted() });
        }
    }
    let mut io = io_take(&mut work);
    let r = full_scan(app, &mut io, &roots, true);
    io_put(&mut work, io);
    drop(work);
    if let Err(e) = r {
        if !INDEX.lock().ready {
            WANTED.store(true, Ordering::Relaxed);
        }
        return Err(e);
    }
    let ix = INDEX.lock();
    Ok(LibrarySnapshot { seq: ix.seq, clips: ix.sorted() })
}

// ---------------------------------------------------------------------------
// The work thread
// ---------------------------------------------------------------------------

enum Msg {
    Paths(Vec<(PathBuf, Kind)>, bool),
    Rename { from: PathBuf, to: PathBuf, ours: bool },
    Saved(Box<ClipMetadata>),
    Meta(Vec<String>),
    /// A whole scan; `true` when our own code asked (never put off).
    Rescan(bool),
    /// Read these folders again (a watch overflowed, came back or opened).
    Dirs(Vec<PathBuf>),
}

impl Msg {
    /// Our own actions go out at once; the watch's are gathered.
    fn urgent(&self) -> bool {
        match self {
            Msg::Paths(_, now) => *now,
            Msg::Rename { ours, .. } => *ours,
            Msg::Saved(_) | Msg::Meta(_) | Msg::Rescan(_) => true,
            Msg::Dirs(_) => false,
        }
    }
}

enum Op {
    Path(PathBuf, Kind),
    Rename(PathBuf, PathBuf, bool),
    Saved(Box<ClipMetadata>),
    Meta(Vec<String>),
    Dirs(Vec<PathBuf>),
}

#[derive(Default)]
struct Ops {
    list: Vec<Op>,
    /// Where each path already is in `list` (a file written in many steps is read once).
    at: HashMap<String, usize>,
    rescan: bool,
    rescan_ours: bool,
}

impl Ops {
    fn push(&mut self, m: Msg) {
        match m {
            Msg::Paths(ps, _) => {
                for (p, kind) in ps {
                    let k = norm(&p);
                    if let Some(&i) = self.at.get(&k) {
                        if let Op::Path(_, old) = &mut self.list[i] {
                            if matches!(*old, Kind::Modified | Kind::Recheck) {
                                *old = kind;
                            }
                            continue;
                        }
                    }
                    self.at.insert(k, self.list.len());
                    self.list.push(Op::Path(p, kind));
                }
            }
            Msg::Rename { from, to, ours } => {
                // Order matters around a rename: later changes are new entries.
                self.at.clear();
                self.list.push(Op::Rename(from, to, !ours));
            }
            Msg::Saved(c) => self.list.push(Op::Saved(c)),
            Msg::Meta(p) => self.list.push(Op::Meta(p)),
            Msg::Dirs(d) => self.list.push(Op::Dirs(d)),
            Msg::Rescan(ours) => {
                self.rescan = true;
                self.rescan_ours |= ours;
            }
        }
    }
    fn is_empty(&self) -> bool {
        self.list.is_empty() && !self.rescan
    }
}

/// Applies a batch: everything our code or the watch reported, in order.
/// Returns `true` when it needed a whole scan that was put off (one at most
/// every `SCAN_GAP`, unless our own code asked).
fn flush(app: &AppHandle, ops: Ops) -> bool {
    let roots = Roots::read(&app.state::<AppState>());
    let mut work = WORK.lock();
    let mut io = io_take(&mut work);
    let later = flush_with(app, &mut io, &roots, ops);
    io_put(&mut work, io);
    later
}

fn scan_allowed() -> bool {
    LAST_SCAN.lock().map_or(true, |t| t.elapsed() >= SCAN_GAP)
}

fn flush_with(app: &AppHandle, io: &mut Io, roots: &Roots, ops: Ops) -> bool {
    let state = app.state::<AppState>();
    let (ready, sig, writing) = {
        let ix = INDEX.lock();
        (ix.ready, ix.sig.clone(), ix.writing_keys())
    };
    let mut d = LibraryDelta::default();
    if !ready {
        // No window has the list yet: just name the folders for folder views.
        for op in &ops.list {
            dirs_of(op, roots, &mut d);
        }
        emit(app, &mut INDEX.lock(), d);
        return false;
    }
    if ops.rescan || ops.list.len() > BIG_BATCH || sig != roots.sig() {
        for op in &ops.list {
            dirs_of(op, roots, &mut d);
        }
        let now = ops.rescan_ours || sig != roots.sig() || scan_allowed();
        if now {
            // Renames the watch saw: stars and tags follow before the scan
            // replaces the list.
            {
                let mut meta = state.clip_meta.lock();
                for op in &ops.list {
                    if let Op::Rename(from, to, true) = op {
                        let (f, t) = (from.to_string_lossy(), to.to_string_lossy());
                        meta.migrate(&f, &t).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
                        meta.migrate_prefix(&f, &t).unwrap_or_else(|e| log::error!("[lastshot] {e}"));
                    }
                }
            }
            if let Err(e) = full_scan(app, io, roots, true) {
                log::warn!("[lastshot] library scan failed: {e}");
            }
        }
        emit(app, &mut INDEX.lock(), d);
        return !now;
    }
    // Read the disk first (only the work lock held)...
    io.prefetch(roots, &ops.list, &writing);
    // ...then change the list.
    let mut ix = INDEX.lock();
    let mut meta = state.clip_meta.lock();
    let mut ctx = Ctx { roots, meta: &mut meta, io };
    let mut gone = Vec::new();
    for op in ops.list {
        match op {
            Op::Path(p, kind) => ix.apply_path(&mut ctx, &p, kind, &mut d, &mut gone),
            Op::Rename(from, to, migrate) => ix.apply_rename(&mut ctx, &from, &to, migrate, &mut d, &mut gone),
            Op::Saved(c) => {
                let p = PathBuf::from(&c.path);
                d.dir(p.parent());
                let known = ProbeResult { duration_seconds: c.duration_seconds, width: c.width, height: c.height, fps: c.fps, has_audio: c.has_audio };
                if let Some(mut e) = ctx.io.stat(&p).and_then(|m| ctx.entry_for(&p, &m, Some(&known))) {
                    e.writing = false;
                    ix.put(e, &mut d);
                }
            }
            Op::Meta(paths) => ix.apply_meta(&mut ctx, &paths, &mut d),
            Op::Dirs(ds) => {
                for x in ds {
                    if roots.in_shots(&x) {
                        d.shots = true;
                    }
                    d.dir(Some(&x));
                }
            }
        }
    }
    ix.pair_moves(&mut ctx, &mut d, &mut gone);
    drop(meta);
    emit(app, &mut ix, d);
    false
}

/// The folders an op touches (no clip work).
fn dirs_of(op: &Op, roots: &Roots, d: &mut LibraryDelta) {
    let one = |p: &Path, d: &mut LibraryDelta| {
        d.dir(p.parent());
        if roots.in_shots(p) {
            d.shots = true;
        }
        if looks_like_dir(p) && roots.lists_folder(p) {
            d.folders = true;
        }
    };
    match op {
        Op::Path(p, _) => one(p, d),
        Op::Rename(a, b, _) => {
            one(a, d);
            one(b, d);
        }
        Op::Saved(c) => one(Path::new(&c.path), d),
        Op::Meta(_) => {}
        Op::Dirs(ds) => {
            for x in ds {
                d.dir(Some(x));
            }
        }
    }
}

fn recheck_writing(app: &AppHandle) {
    let paths = INDEX.lock().writing();
    if paths.is_empty() {
        return;
    }
    let mut ops = Ops::default();
    ops.push(Msg::Paths(paths.into_iter().map(|p| (p, Kind::Recheck)).collect(), true));
    flush(app, ops);
}

/// Windows' background mode for this thread: low CPU and disk priority, so
/// a game (or anything the user does) always goes first.
fn background_priority() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

/// Runs `f`; a panic is logged instead of ending the thread.
fn guarded(what: &str, f: impl FnOnce()) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err() {
        log::error!("[lastshot] library feed: {what} failed (panic); the feed goes on");
    }
}

fn run_on(app: AppHandle, rx: &Receiver<Msg>) {
    background_priority();
    let mut ops = Ops::default();
    let mut first: Option<Instant> = None;
    let mut last = Instant::now();
    let mut urgent = false;
    let start = Instant::now();
    let (mut next_writing, mut next_roots, mut next_check, mut next_poll, mut next_save, mut next_dirs) = (
        start + WRITING_EVERY,
        start + ROOTS_EVERY,
        start + CHECK_EVERY,
        start + POLL_EVERY,
        start + CACHE_SAVE_EVERY,
        start + DIRS_POLL_EVERY,
    );
    // A whole scan that was put off (`SCAN_GAP`).
    let mut scan_at: Option<Instant> = None;
    // Sleep shows as a jump of the wall clock (or of the monotonic one).
    let (mut wall, mut mono) = (std::time::SystemTime::now(), Instant::now());
    loop {
        let now = Instant::now();
        let mut deadline = next_writing.min(next_roots).min(next_check).min(next_poll).min(next_save).min(next_dirs);
        if let Some(t) = scan_at {
            deadline = deadline.min(t);
        }
        if let Some(f) = first {
            deadline = deadline.min(if urgent { now } else { (last + QUIET).min(f + MAX_WAIT) });
        }
        match rx.recv_timeout(deadline.saturating_duration_since(now)) {
            Ok(m) => {
                let now = Instant::now();
                urgent |= m.urgent();
                ops.push(m);
                while let Ok(m) = rx.try_recv() {
                    urgent |= m.urgent();
                    ops.push(m);
                }
                first.get_or_insert(now);
                last = now;
                if !urgent {
                    continue;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        let now = Instant::now();
        let (w2, m2) = (std::time::SystemTime::now(), now);
        let wall_gap = w2.duration_since(wall).unwrap_or_default();
        let mono_gap = m2.duration_since(mono);
        (wall, mono) = (w2, m2);
        if mono_gap > WAKE_GAP || wall_gap > mono_gap + WAKE_GAP {
            // The PC slept: drives and shares may have come and gone.
            log::info!("[lastshot] library: the PC woke up; checking the folders");
            REOPEN.store(true, Ordering::Relaxed);
            #[cfg(windows)]
            watch::wake();
            ops.push(Msg::Rescan(false));
            first.get_or_insert(now);
        }
        if let Some(f) = first {
            if urgent || now >= last + QUIET || now >= f + MAX_WAIT {
                let batch = std::mem::take(&mut ops);
                first = None;
                urgent = false;
                if !batch.is_empty() {
                    let mut later = false;
                    guarded("a batch", || later = flush(&app, batch));
                    if later {
                        let t = LAST_SCAN.lock().map_or(now, |t| t + SCAN_GAP);
                        scan_at = Some(scan_at.map_or(t, |x| x.min(t)));
                    }
                }
            }
        }
        if scan_at.is_some_and(|t| now >= t) {
            scan_at = None;
            if INDEX.lock().ready {
                guarded("a scan", || {
                    if let Err(e) = scan_now(&app) {
                        log::warn!("[lastshot] library scan failed: {e}");
                    }
                });
            }
        }
        if now >= next_writing {
            next_writing = now + WRITING_EVERY;
            guarded("the writing check", || {
                recheck_writing(&app);
                tell_soft_due(&app);
            });
        }
        if now >= next_roots {
            next_roots = now + ROOTS_EVERY;
            // New or removed linked folders: their clips arrive as a delta.
            let roots = Roots::read(&app.state::<AppState>());
            let changed = {
                let ix = INDEX.lock();
                ix.ready && ix.sig != roots.sig()
            };
            if changed {
                guarded("a scan", || {
                    if let Err(e) = scan_now(&app) {
                        log::warn!("[lastshot] library scan failed: {e}");
                    }
                });
            }
        }
        if now >= next_poll {
            next_poll = now + POLL_EVERY;
            let ready = INDEX.lock().ready;
            if (ready && !POLLED.lock().is_empty()) || (!ready && WANTED.load(Ordering::Relaxed)) {
                // Folders that cannot be watched; or the first scan failed
                // (a drive not there yet at startup) and a window waits.
                guarded("a scan", || {
                    if let Err(e) = scan_now(&app) {
                        log::debug!("[lastshot] library scan failed again: {e}");
                    }
                });
            }
        }
        if now >= next_dirs {
            next_dirs = now + DIRS_POLL_EVERY;
            let dirs = POLL_DIRS.lock().clone();
            if !dirs.is_empty() {
                let mut o = Ops::default();
                o.push(Msg::Dirs(dirs));
                guarded("a folder check", || {
                    flush(&app, o);
                });
            }
        }
        if now >= next_check {
            next_check = now + CHECK_EVERY;
            if INDEX.lock().ready {
                guarded("the 5-minute check", || {
                    if let Err(e) = scan_now(&app) {
                        log::warn!("[lastshot] library scan failed: {e}");
                    }
                });
            }
        }
        if now >= next_save {
            next_save = now + CACHE_SAVE_EVERY;
            if CACHE_DIRTY.swap(false, Ordering::Relaxed) {
                let work = WORK.lock();
                if let Some(c) = work.as_ref() {
                    c.save();
                }
            }
        }
    }
}

fn send(m: Msg) {
    if let Some(tx) = TX.lock().as_ref() {
        let _ = tx.send(m);
    }
}

// ---------------------------------------------------------------------------
// What the rest of the app calls
// ---------------------------------------------------------------------------

/// Our own code made, changed or removed these files or folders: every
/// window shows it at once (no wait for the watch).
pub fn touched<P: AsRef<Path>>(paths: &[P]) {
    if paths.is_empty() {
        return;
    }
    send(Msg::Paths(paths.iter().map(|p| (p.as_ref().to_path_buf(), Kind::Touched)).collect(), true));
}

/// Our own rename or move (stars and tags already moved with it).
pub fn renamed(from: impl Into<PathBuf>, to: impl Into<PathBuf>) {
    send(Msg::Rename { from: from.into(), to: to.into(), ours: true });
}

/// A clip we just wrote (its length and size are known: no probe).
pub fn saved(clip: &ClipMetadata) {
    send(Msg::Saved(Box::new(clip.clone())));
}

/// Stars, tags or markers changed for these clips.
pub fn meta_changed(paths: &[String]) {
    if !paths.is_empty() {
        send(Msg::Meta(paths.to_vec()));
    }
}

/// Many files changed at once (cleared library, a repair): one scan.
pub fn rescan() {
    send(Msg::Rescan(true));
}

/// Starts the work thread and the folder watch. A panic in either is
/// logged and the thread starts again (the list is scanned once after).
pub fn start(app: &AppHandle) {
    let (tx, rx) = std::sync::mpsc::channel();
    *TX.lock() = Some(tx.clone());
    let a = app.clone();
    let _ = std::thread::Builder::new().name("lastshot-library".into()).spawn(move || {
        let rx = std::sync::Arc::new(Mutex::new(rx));
        loop {
            let (a2, rx2) = (a.clone(), rx.clone());
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                // The receiver is borrowed for the thread's life; a panic gives it back.
                let guard = rx2.lock();
                run_on(a2, &guard);
            }));
            if r.is_ok() {
                return; // the app is closing
            }
            log::error!("[lastshot] library feed stopped (panic); starting it again");
            std::thread::sleep(Duration::from_secs(2));
            send(Msg::Rescan(true));
        }
    });
    #[cfg(windows)]
    {
        let a = app.clone();
        let _ = std::thread::Builder::new().name("lastshot-libwatch".into()).spawn(move || loop {
            let (a2, tx2) = (a.clone(), tx.clone());
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || watch::run(a2, tx2))).is_ok() {
                return;
            }
            log::error!("[lastshot] library watch stopped (panic); starting it again");
            std::thread::sleep(Duration::from_secs(5));
        });
    }
}

/// The whole library (newest first) and the `seq` it is current to.
#[tauri::command]
pub async fn get_library(app: AppHandle, rescan: Option<bool>) -> Result<LibrarySnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&app, rescan.unwrap_or(false)))
        .await
        .map_err(|e| format!("library task failed: {e}"))?
}

/// The folders this window shows right now (folder views, a playlist), so
/// changes there arrive too. Replaces the window's earlier list.
#[tauri::command]
pub fn library_watch_dirs(window: tauri::WebviewWindow, dirs: Vec<String>) {
    let list: Vec<PathBuf> = dirs.into_iter().filter(|d| !d.trim().is_empty()).map(PathBuf::from).take(32).collect();
    {
        let mut l = LEASES.lock();
        if list.is_empty() {
            l.remove(window.label());
        } else {
            l.insert(window.label().to_string(), list);
        }
    }
    // The watch picks the change up now, not on its next round.
    #[cfg(windows)]
    watch::wake();
}

// ---------------------------------------------------------------------------
// The folder watch (Windows)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod watch {
    use super::*;
    use std::sync::atomic::AtomicIsize;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, ERROR_NOTIFY_ENUM_DIR, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadDirectoryChangesW, FILE_ACTION_ADDED, FILE_ACTION_MODIFIED, FILE_ACTION_REMOVED, FILE_ACTION_RENAMED_NEW_NAME,
        FILE_ACTION_RENAMED_OLD_NAME, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_DIR_NAME,
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects};
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    /// One wait covers at most 64 handles: the wake-up event and 63 watches.
    const MAX_WATCHES: usize = 63;
    const BUF_WORDS: usize = 16 * 1024; // 64 KB (the most a network share allows)
    /// A missing folder is looked for this often (a network path at most
    /// every 30 s: asking an offline share can take seconds).
    const MISSING_EVERY: Duration = Duration::from_secs(2);
    const MISSING_NET_MAX: Duration = Duration::from_secs(30);

    /// The watch thread's wake-up event (a lease changed, the PC woke up).
    static WAKE: AtomicIsize = AtomicIsize::new(0);

    pub(super) fn wake() {
        let h = WAKE.load(Ordering::Relaxed);
        if h != 0 {
            unsafe {
                let _ = SetEvent(HANDLE(h as *mut _));
            }
        }
    }

    /// One change the watch saw, in the order it happened.
    pub(super) enum Ev {
        Path(PathBuf, Kind),
        Rename(PathBuf, PathBuf),
    }

    struct Watch {
        key: String,
        dir: PathBuf,
        recursive: bool,
        lib: bool,
        h: HANDLE,
        ev: HANDLE,
        ov: Box<OVERLAPPED>,
        buf: Box<[u32]>,
        open: bool,
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            self.close();
        }
    }

    impl Watch {
        fn open(dir: &Path, recursive: bool, lib: bool) -> Option<Watch> {
            unsafe {
                let h = CreateFileW(
                    &HSTRING::from(dir.as_os_str()),
                    FILE_LIST_DIRECTORY.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    HANDLE::default(),
                )
                .ok()?;
                let Ok(ev) = CreateEventW(None, true, false, PCWSTR::null()) else {
                    let _ = CloseHandle(h);
                    return None;
                };
                let mut w = Watch {
                    key: norm(dir),
                    dir: dir.to_path_buf(),
                    recursive,
                    lib,
                    h,
                    ev,
                    ov: Box::new(OVERLAPPED::default()),
                    buf: vec![0u32; BUF_WORDS].into_boxed_slice(),
                    open: true,
                };
                w.ov.hEvent = ev;
                if !w.arm() {
                    return None; // dropped: closed
                }
                Some(w)
            }
        }

        fn arm(&mut self) -> bool {
            unsafe {
                let _ = ResetEvent(self.ev);
                ReadDirectoryChangesW(
                    self.h,
                    self.buf.as_mut_ptr() as *mut _,
                    (self.buf.len() * 4) as u32,
                    self.recursive,
                    FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE,
                    None,
                    Some(&mut *self.ov as *mut OVERLAPPED),
                    None,
                )
                .is_ok()
            }
        }

        /// Closes the handles once (also on drop, and on a panic's unwind).
        fn close(&mut self) {
            if !std::mem::replace(&mut self.open, false) {
                return;
            }
            unsafe {
                let _ = CancelIoEx(self.h, Some(&*self.ov as *const OVERLAPPED));
                // The cancelled read must finish before its buffer goes away.
                let mut n = 0u32;
                let _ = GetOverlappedResult(self.h, &*self.ov, &mut n, true);
                let _ = CloseHandle(self.h);
                let _ = CloseHandle(self.ev);
            }
        }

        /// The changes in the buffer (`n` bytes), in order, renames paired.
        fn read(&self, n: usize) -> Vec<Ev> {
            let mut out = Vec::new();
            let mut old: Option<PathBuf> = None;
            let base = self.buf.as_ptr() as *const u8;
            let mut off = 0usize;
            while off + std::mem::size_of::<FILE_NOTIFY_INFORMATION>() <= n {
                let info = unsafe { &*(base.add(off) as *const FILE_NOTIFY_INFORMATION) };
                let len = info.FileNameLength as usize / 2;
                let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), len) };
                let full = self.dir.join(String::from_utf16_lossy(name));
                match info.Action {
                    FILE_ACTION_ADDED => out.push(Ev::Path(full, Kind::Added)),
                    FILE_ACTION_REMOVED => out.push(Ev::Path(full, Kind::Removed)),
                    FILE_ACTION_MODIFIED => out.push(Ev::Path(full, Kind::Modified)),
                    FILE_ACTION_RENAMED_OLD_NAME => {
                        if let Some(o) = old.replace(full) {
                            out.push(Ev::Path(o, Kind::Removed));
                        }
                    }
                    FILE_ACTION_RENAMED_NEW_NAME => match old.take() {
                        Some(o) => out.push(Ev::Rename(o, full)),
                        None => out.push(Ev::Path(full, Kind::Added)),
                    },
                    _ => {}
                }
                if info.NextEntryOffset == 0 {
                    break;
                }
                off += info.NextEntryOffset as usize;
            }
            if let Some(o) = old {
                out.push(Ev::Path(o, Kind::Removed));
            }
            out
        }
    }

    /// Sends what a watch saw, keeping its order (runs of plain changes go
    /// as one message, each rename on its own between them).
    pub(super) fn send_in_order(tx: &Sender<Msg>, evs: Vec<Ev>) {
        let mut run: Vec<(PathBuf, Kind)> = Vec::new();
        for e in evs {
            match e {
                Ev::Path(p, k) => run.push((p, k)),
                Ev::Rename(from, to) => {
                    if !run.is_empty() {
                        let _ = tx.send(Msg::Paths(std::mem::take(&mut run), false));
                    }
                    let _ = tx.send(Msg::Rename { from, to, ours: false });
                }
            }
        }
        if !run.is_empty() {
            let _ = tx.send(Msg::Paths(run, false));
        }
    }

    /// The folders to watch: the library's (with subfolders) and the ones
    /// windows show (without), each once.
    fn wanted(app: &AppHandle) -> Vec<(PathBuf, bool, bool)> {
        let Some(state) = app.try_state::<AppState>() else { return Vec::new() };
        let roots = Roots::read(&state);
        let mut out: Vec<(PathBuf, bool, bool)> = roots.watched().into_iter().map(|(p, lib)| (p, true, lib)).collect();
        let windows = app.webview_windows();
        let mut leases = LEASES.lock();
        leases.retain(|label, _| windows.contains_key(label));
        for d in leases.values().flatten() {
            if out.iter().any(|(p, rec, _)| (*rec && within(d, p)) || norm(p) == norm(d)) {
                continue;
            }
            out.push((d.clone(), false, false));
        }
        out
    }

    fn is_net(p: &Path) -> bool {
        let s = p.to_string_lossy();
        s.starts_with("\\\\") || s.starts_with("//")
    }

    pub fn run(app: AppHandle, tx: Sender<Msg>) {
        let wake_ev = match unsafe { CreateEventW(None, false, false, PCWSTR::null()) } {
            Ok(h) => h,
            Err(_) => HANDLE::default(),
        };
        WAKE.store(wake_ev.0 as isize, Ordering::Relaxed);
        let mut ws: Vec<Watch> = Vec::new();
        // Missing folders: when each is looked for next, and the wait.
        let mut missing: HashMap<String, (Instant, Duration)> = HashMap::new();
        let mut next = Instant::now();
        let mut first_round = true;
        let mut said_full = false;
        loop {
            if REOPEN.swap(false, Ordering::Relaxed) {
                // After sleep a share's handle can be dead without saying so.
                ws.clear();
                missing.clear();
            }
            if Instant::now() >= next {
                next = Instant::now() + Duration::from_secs(2);
                let want = wanted(&app);
                ws.retain_mut(|w| {
                    let keep = want.iter().any(|(p, rec, _)| *rec == w.recursive && norm(p) == w.key) && w.dir.is_dir();
                    if !keep {
                        w.close();
                    }
                    keep
                });
                let (mut polled, mut poll_dirs) = (Vec::new(), Vec::new());
                let now = Instant::now();
                for (dir, rec, lib) in want {
                    let key = norm(&dir);
                    if ws.iter().any(|w| w.key == key && w.recursive == rec) {
                        continue;
                    }
                    if missing.get(&key).is_some_and(|(at, _)| now < *at) {
                        continue;
                    }
                    if !dir.is_dir() {
                        let wait = missing.get(&key).map_or(MISSING_EVERY, |(_, w)| if is_net(&dir) { (*w * 2).min(MISSING_NET_MAX) } else { MISSING_EVERY });
                        missing.insert(key, (now + wait, wait));
                        continue;
                    }
                    missing.remove(&key);
                    let opened = if ws.len() >= MAX_WATCHES { None } else { Watch::open(&dir, rec, lib) };
                    match opened {
                        Some(w) => {
                            // Whatever happened before the watch was on is
                            // read once: a library folder that just appeared
                            // (a drive plugged in, a share mounted after
                            // startup, back from sleep) is scanned; a shown
                            // folder is read again by its window. At startup
                            // the first scan covers the library.
                            if lib {
                                if !first_round || INDEX.lock().ready {
                                    let _ = tx.send(Msg::Rescan(false));
                                }
                            } else {
                                let _ = tx.send(Msg::Dirs(vec![dir.clone()]));
                            }
                            ws.push(w);
                        }
                        None if lib => polled.push(dir),
                        None => poll_dirs.push(dir),
                    }
                }
                first_round = false;
                if (!polled.is_empty() || !poll_dirs.is_empty()) && !said_full {
                    said_full = true;
                    let one = polled.first().or(poll_dirs.first()).map(|p| p.display().to_string()).unwrap_or_default();
                    log::warn!("[lastshot] library watch: {} folder(s) are checked now and then instead ({one})", polled.len() + poll_dirs.len());
                }
                *POLLED.lock() = polled;
                *POLL_DIRS.lock() = poll_dirs;
            }
            let mut events: Vec<HANDLE> = Vec::with_capacity(ws.len() + 1);
            if !wake_ev.is_invalid() {
                events.push(wake_ev);
            }
            let skip = events.len();
            events.extend(ws.iter().map(|w| w.ev));
            if events.is_empty() {
                std::thread::sleep(Duration::from_millis(1000));
                continue;
            }
            let r = unsafe { WaitForMultipleObjects(&events, false, 1000) };
            if r == WAIT_TIMEOUT {
                continue;
            }
            let at = r.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
            if at < skip {
                next = Instant::now(); // woken: look at the folders now
                continue;
            }
            let i = at - skip;
            if i >= ws.len() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            let w = &mut ws[i];
            let mut n = 0u32;
            let res = unsafe { GetOverlappedResult(w.h, &*w.ov, &mut n, false) };
            let overflow = match &res {
                Ok(()) => n == 0,
                Err(e) => e.code() == ERROR_NOTIFY_ENUM_DIR.to_hresult(),
            };
            if res.is_err() && !overflow {
                // The folder went away (deleted, drive unplugged).
                let w = ws.remove(i);
                let _ = tx.send(if w.lib { Msg::Rescan(false) } else { Msg::Dirs(vec![w.dir.clone()]) });
                continue;
            }
            if overflow {
                let _ = tx.send(if w.lib { Msg::Rescan(false) } else { Msg::Dirs(vec![w.dir.clone()]) });
            } else {
                send_in_order(&tx, w.read(n as usize));
            }
            if !w.arm() {
                let w = ws.remove(i);
                let _ = tx.send(if w.lib { Msg::Rescan(false) } else { Msg::Dirs(vec![w.dir.clone()]) });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-feed-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    struct T {
        dir: PathBuf,
        roots: Roots,
        meta: ClipMetaStore,
        ix: Index,
        cache: Option<ProbeCache>,
    }

    impl T {
        fn new(name: &str) -> T {
            let dir = tmp(name);
            let save = dir.join("Clips");
            std::fs::create_dir_all(&save).unwrap();
            let roots = Roots { save: save.clone(), extra: vec![], shots: save.join("Screenshots") };
            let meta = ClipMetaStore::at(dir.join("meta.json"));
            // An empty probe cache that never touches the real one.
            let ix = Index { ready: true, ..Index::default() };
            T { dir, roots, meta, ix, cache: Some(ProbeCache::default()) }
        }
        fn save(&self) -> PathBuf {
            self.roots.save.clone()
        }
        fn run(&mut self, f: impl FnOnce(&mut Index, &mut Ctx, &mut LibraryDelta, &mut Vec<ClipMetadata>)) -> LibraryDelta {
            let mut d = LibraryDelta::default();
            let mut gone = Vec::new();
            // A fresh look at the disk per batch, as in the app.
            let mut io = Io::new(self.cache.take().unwrap_or_default());
            let mut ctx = Ctx { roots: &self.roots, meta: &mut self.meta, io: &mut io };
            f(&mut self.ix, &mut ctx, &mut d, &mut gone);
            self.ix.pair_moves(&mut ctx, &mut d, &mut gone);
            self.cache = Some(io.cache);
            let mut soft = std::mem::take(&mut d.soft);
            d.dirs.append(&mut soft);
            d.tidy();
            d
        }
        fn path(&mut self, p: &Path, kind: Kind) -> LibraryDelta {
            let p = p.to_path_buf();
            self.run(|ix, ctx, d, g| ix.apply_path(ctx, &p, kind, d, g))
        }
    }

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn a_new_clip_is_added_once_and_a_second_look_changes_nothing() {
        let mut t = T::new("add");
        let f = t.save().join("Roblox").join("a.mp4");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, b"not really a video").unwrap();
        let d = t.path(&f, Kind::Added);
        assert_eq!(d.added.len(), 1);
        assert_eq!(d.added[0].game.as_deref(), Some("Roblox"));
        assert!(d.dirs.iter().any(|x| x.ends_with("Roblox")));
        assert!(!d.added[0].writing);
        let d = t.path(&f, Kind::Modified);
        assert!(!d.has_clips(), "same file, same size: nothing to tell");
        // Written again (bigger): one change.
        std::fs::write(&f, b"not really a video, but longer now").unwrap();
        let d = t.path(&f, Kind::Modified);
        assert_eq!(d.changed.len(), 1);
        assert_eq!(d.changed[0].size_bytes, 34);
    }

    #[test]
    fn other_files_only_name_their_folder_and_pictures_in_shots_say_so() {
        let mut t = T::new("other");
        let txt = t.save().join("notes.txt");
        std::fs::write(&txt, b"x").unwrap();
        let d = t.path(&txt, Kind::Added);
        assert!(!d.has_clips() && !d.shots);
        assert_eq!(d.dirs.len(), 1);
        let shots = t.roots.shots.clone();
        std::fs::create_dir_all(&shots).unwrap();
        let png = shots.join("shot.png");
        std::fs::write(&png, b"x").unwrap();
        let d = t.path(&png, Kind::Added);
        assert!(d.shots && !d.has_clips());
    }

    #[test]
    fn deleting_a_clip_or_its_folder_removes_it() {
        let mut t = T::new("del");
        let g = t.save().join("Game");
        std::fs::create_dir_all(&g).unwrap();
        let a = g.join("a.mp4");
        let b = g.join("b.mkv");
        std::fs::write(&a, b"1").unwrap();
        std::fs::write(&b, b"22").unwrap();
        t.path(&a, Kind::Added);
        t.path(&b, Kind::Added);
        std::fs::remove_file(&a).unwrap();
        let d = t.path(&a, Kind::Removed);
        assert_eq!(d.removed, vec![a.to_string_lossy().to_string()]);
        std::fs::remove_dir_all(&g).unwrap();
        let d = t.path(&g, Kind::Removed);
        assert_eq!(d.removed, vec![b.to_string_lossy().to_string()]);
        assert!(d.folders);
        assert!(t.ix.clips.is_empty());
    }

    #[test]
    fn a_rename_keeps_stars_and_says_renamed() {
        let mut t = T::new("ren");
        let a = t.save().join("a.mp4");
        std::fs::write(&a, b"abc").unwrap();
        t.path(&a, Kind::Added);
        let a_s = a.to_string_lossy().to_string();
        let _ = t.meta.set_favorite(&a_s, true);
        t.run(|ix, ctx, d, _| ix.apply_meta(ctx, std::slice::from_ref(&a_s), d));
        let b = t.save().join("best.mp4");
        std::fs::rename(&a, &b).unwrap();
        // As File Explorer reports it (old + new name): stars move too.
        let d = t.run(|ix, ctx, d, g| ix.apply_rename(ctx, &a, &b, true, d, g));
        assert_eq!(d.renamed.len(), 1, "{d:?}");
        assert_eq!(d.renamed[0].from, a_s);
        assert!(d.renamed[0].clip.favorite);
        assert!(d.added.is_empty() && d.removed.is_empty());
        assert!(t.meta.get(&b.to_string_lossy()).favorite);
        // The same rename reported again by the watch: nothing new.
        let d = t.run(|ix, ctx, d, g| ix.apply_rename(ctx, &a, &b, true, d, g));
        assert!(!d.has_clips(), "{d:?}");
    }

    #[test]
    fn a_folder_rename_moves_its_clips() {
        let mut t = T::new("dirren");
        let g = t.save().join("Old");
        std::fs::create_dir_all(&g).unwrap();
        let a = g.join("a.mp4");
        std::fs::write(&a, b"abc").unwrap();
        t.path(&a, Kind::Added);
        let n = t.save().join("New");
        std::fs::rename(&g, &n).unwrap();
        let d = t.run(|ix, ctx, d, gn| ix.apply_rename(ctx, &g, &n, true, d, gn));
        assert_eq!(d.renamed.len(), 1);
        assert_eq!(d.renamed[0].clip.path, n.join("a.mp4").to_string_lossy());
        assert_eq!(d.renamed[0].clip.game.as_deref(), Some("New"));
        assert!(d.folders);
    }

    #[test]
    fn delete_then_add_in_one_batch_is_a_move_and_tags_follow() {
        let mut t = T::new("move");
        let a = t.save().join("a.mp4");
        std::fs::write(&a, b"abcd").unwrap();
        t.path(&a, Kind::Added);
        let a_s = a.to_string_lossy().to_string();
        t.meta.add_tag_many(std::slice::from_ref(&a_s), "best").unwrap();
        let sub = t.save().join("Keep");
        std::fs::create_dir_all(&sub).unwrap();
        let b = sub.join("a.mp4");
        std::fs::rename(&a, &b).unwrap();
        let (a2, b2) = (a.clone(), b.clone());
        let d = t.run(move |ix, ctx, d, g| {
            ix.apply_path(ctx, &a2, Kind::Removed, d, g);
            ix.apply_path(ctx, &b2, Kind::Added, d, g);
        });
        assert_eq!(d.renamed.len(), 1, "{d:?}");
        assert!(d.added.is_empty() && d.removed.is_empty());
        assert_eq!(d.renamed[0].clip.tags, vec!["best".to_string()]);
    }

    #[test]
    fn a_copy_to_another_drive_and_its_delete_seconds_apart_keep_the_stars() {
        // Copy first (File Explorer to another drive), delete in a later batch.
        let mut t = T::new("xdrive");
        let a = t.save().join("a.mp4");
        std::fs::write(&a, b"abcde").unwrap();
        t.path(&a, Kind::Added);
        let a_s = a.to_string_lossy().to_string();
        let _ = t.meta.set_favorite(&a_s, true);
        let other = t.save().join("Other");
        std::fs::create_dir_all(&other).unwrap();
        let b = other.join("a.mp4");
        std::fs::copy(&a, &b).unwrap();
        let d = t.path(&b, Kind::Added);
        assert!(!d.added[0].favorite);
        std::fs::remove_file(&a).unwrap();
        let d = t.path(&a, Kind::Removed);
        assert_eq!(d.removed, vec![a_s.clone()]);
        let c = d.changed.iter().find(|c| c.path == b.to_string_lossy()).expect("the copy gets the star");
        assert!(c.favorite);
        assert!(t.meta.get(&b.to_string_lossy()).favorite);

        // Delete first, the copy shows up in a later batch.
        let c2 = other.join("c.mp4");
        let c1 = t.save().join("c.mp4");
        std::fs::write(&c1, b"xyz").unwrap();
        t.path(&c1, Kind::Added);
        let c1_s = c1.to_string_lossy().to_string();
        t.meta.add_tag_many(std::slice::from_ref(&c1_s), "best").unwrap();
        std::fs::rename(&c1, &c2).unwrap();
        t.path(&c1, Kind::Removed);
        let d = t.path(&c2, Kind::Added);
        assert_eq!(d.added[0].tags, vec!["best".to_string()], "{d:?}");
    }

    #[test]
    fn folder_names_with_a_dot_are_folders_and_long_paths_are_one_key() {
        for dir in ["Season 1.5", "v2.0", "My.Best Clips", "Clips"] {
            assert!(looks_like_dir(Path::new(dir)), "{dir}");
        }
        for file in ["a.mp4", "shot.png", "notes.txt", "x.jpeg"] {
            assert!(!looks_like_dir(Path::new(file)), "{file}");
        }
        assert_eq!(norm(Path::new(r"\\?\D:\Clips\A.mp4")), norm(Path::new("d:/clips/a.mp4")));
        assert_eq!(norm(Path::new(r"\\?\UNC\nas\share\x")), r"\\nas\share\x");
        // A dotted folder removed (no longer there to ask) changes the Folders list.
        let mut t = T::new("dotdir");
        let d = t.path(&t.save().join("Season 1.5"), Kind::Removed);
        assert!(d.folders);
    }

    #[cfg(windows)]
    #[test]
    fn the_watch_keeps_the_order_of_renames_and_changes() {
        use super::watch::{send_in_order, Ev};
        let (tx, rx) = std::sync::mpsc::channel();
        let (a, b) = (PathBuf::from(r"C:\a.mp4"), PathBuf::from(r"C:\b.mp4"));
        send_in_order(&tx, vec![Ev::Path(a.clone(), Kind::Modified), Ev::Rename(a.clone(), b.clone()), Ev::Path(a.clone(), Kind::Added)]);
        let mut o = Ops::default();
        while let Ok(m) = rx.try_recv() {
            o.push(m);
        }
        let kinds: Vec<String> = o
            .list
            .iter()
            .map(|op| match op {
                Op::Path(p, k) => format!("{k:?} {}", p.display()),
                Op::Rename(f, t, _) => format!("rename {} {}", f.display(), t.display()),
                _ => "other".into(),
            })
            .collect();
        assert_eq!(kinds, vec![r"Modified C:\a.mp4", r"rename C:\a.mp4 C:\b.mp4", r"Added C:\a.mp4"]);
    }

    #[test]
    fn a_folder_copied_in_brings_its_clips_as_deep_as_the_scan() {
        let mut t = T::new("tree");
        let top = t.save().join("Season");
        let deep = top.join("a").join("b");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(top.join("x.mp4"), b"1").unwrap();
        std::fs::write(deep.join("y.mov"), b"1").unwrap();
        let too_deep = deep.join("c").join("d").join("e").join("f");
        std::fs::create_dir_all(&too_deep).unwrap();
        std::fs::write(too_deep.join("too-deep.mp4"), b"1").unwrap();
        let d = t.path(&top, Kind::Added);
        let mut names: Vec<&str> = d.added.iter().map(|c| c.file_name.as_str()).collect();
        names.sort();
        assert_eq!(names, vec!["x.mp4", "y.mov"]);
        assert!(d.folders);
    }

    #[test]
    fn roots_find_the_library_and_its_depth() {
        let r = Roots { save: PathBuf::from(r"C:\Clips"), extra: vec![PathBuf::from(r"D:\More")], shots: PathBuf::from(r"C:\Clips\Screenshots") };
        assert!(r.locate(Path::new(r"C:\Clips\a.mp4")).is_some_and(|(_, l)| l.is_none()));
        assert!(r.locate(Path::new(r"c:\clips\g\a\b\x.mp4")).is_some());
        assert!(r.locate(Path::new(r"C:\Clips\g\a\b\c\d\e\x.mp4")).is_none(), "deeper than the scan");
        assert_eq!(r.locate(Path::new(r"D:\More\x.mp4")).and_then(|(_, l)| l).as_deref(), Some(r"D:\More"));
        assert!(r.locate(Path::new(r"C:\Clipsx\a.mp4")).is_none());
        assert_eq!(r.watched(), vec![(PathBuf::from(r"C:\Clips"), true), (PathBuf::from(r"D:\More"), true)]);
    }

    #[test]
    fn a_full_scan_describes_only_the_difference() {
        let mut t = T::new("diff");
        let a = t.save().join("a.mp4");
        let b = t.save().join("b.mp4");
        std::fs::write(&a, b"1").unwrap();
        std::fs::write(&b, b"1").unwrap();
        t.path(&a, Kind::Added);
        t.path(&b, Kind::Added);
        std::fs::remove_file(&b).unwrap();
        let c = t.save().join("c.mp4");
        std::fs::write(&c, b"12").unwrap();
        let mut cache = ProbeCache::default();
        let (clips, _) = library::scan_library_with(&t.roots.save, &[], false, &mut cache).unwrap();
        let d = t.run(move |ix, ctx, d, g| ix.replace_all(ctx, clips, d, g));
        assert_eq!(d.added.iter().map(|x| x.file_name.as_str()).collect::<Vec<_>>(), vec!["c.mp4"]);
        assert_eq!(d.removed, vec![b.to_string_lossy().to_string()]);
        assert!(d.changed.is_empty(), "{:?}", d.changed);
    }

    #[cfg(windows)]
    #[test]
    fn a_file_still_open_for_writing_is_marked_writing_and_settles() {
        let mut t = T::new("writing");
        let f = t.save().join("rec.mp4");
        let mut h = std::fs::File::create(&f).unwrap();
        use std::io::Write;
        h.write_all(b"growing").unwrap();
        h.flush().unwrap();
        let d = t.path(&f, Kind::Added);
        assert_eq!(d.added.len(), 1);
        assert!(d.added[0].writing);
        // Writes while it is being written are left to the 2 s check.
        assert!(!t.path(&f, Kind::Modified).has_clips());
        drop(h);
        let d = t.path(&f, Kind::Touched);
        assert_eq!(d.changed.len(), 1);
        assert!(!d.changed[0].writing);
    }

    #[test]
    fn ops_read_a_file_once_per_batch() {
        let mut o = Ops::default();
        o.push(Msg::Paths(vec![(PathBuf::from(r"C:\a.mp4"), Kind::Modified), (PathBuf::from(r"C:\A.mp4"), Kind::Added), (PathBuf::from(r"C:\a.mp4"), Kind::Modified)], false));
        assert_eq!(o.list.len(), 1);
        assert!(matches!(o.list[0], Op::Path(_, Kind::Added)));
    }
}
