//! On-disk parts of the Audio guard: snapshot files and the change log.
//!
//! `<app data>/audio-guard/snapshots/<id>.json` and
//! `<app data>/audio-guard/log.jsonl` (rotated to `log.1.jsonl` at 1 MB).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::model::*;

pub struct Store {
    dir: PathBuf,
    /// The newest automatic snapshot, cached (None = read it again).
    latest: parking_lot::Mutex<Option<Option<SnapshotMeta>>>,
}

/// Deleted snapshots stay in the bin this long.
pub const TRASH_KEEP_MS: u64 = 30 * 24 * 3600 * 1000;

/// A snapshot without its contents, for the list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    pub id: String,
    pub name: Option<String>,
    pub time: u64,
    pub reason: String,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(dir.join("snapshots"));
        Self { dir, latest: parking_lot::Mutex::new(None) }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn snap_path(&self, id: &str) -> Option<PathBuf> {
        valid_snapshot_id(id).then(|| self.dir.join("snapshots").join(format!("{id}.json")))
    }

    pub fn new_id(&self, named: bool) -> String {
        let t = now_ms();
        let mut n = 0u32;
        loop {
            let id = format!("{}-{t}-{n}", if named { "scene" } else { "auto" });
            if !self.dir.join("snapshots").join(format!("{id}.json")).exists() {
                return id;
            }
            n += 1;
        }
    }

    pub fn save(&self, s: &Snapshot) -> Result<(), String> {
        let p = self.snap_path(&s.id).ok_or("Bad snapshot id")?;
        self.forget_latest();
        let tmp = p.with_extension("tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &p).map_err(|e| e.to_string())
    }

    pub fn load(&self, id: &str) -> Result<Snapshot, String> {
        let p = self.snap_path(id).ok_or("Bad snapshot id")?;
        let b = fs::read(&p).map_err(|_| "That snapshot is gone".to_string())?;
        serde_json::from_slice(&b).map_err(|e| format!("That snapshot can't be read: {e}"))
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        let p = self.snap_path(id).ok_or("Bad snapshot id")?;
        self.forget_latest();
        fs::remove_file(p).map_err(|e| e.to_string())
    }

    fn trash_dir(&self) -> PathBuf {
        self.dir.join("snapshots").join("deleted")
    }

    /// The user's Delete: the snapshot moves to `snapshots/deleted/` (kept
    /// 30 days) so the toast's Undo, or a later look in the folder, can bring
    /// it back. The time it was deleted is in its name (`<id>@<ms>.json`),
    /// not in the file's date, so a failed date change can't make it look old.
    pub fn trash(&self, id: &str) -> Result<(), String> {
        let p = self.snap_path(id).ok_or("Bad snapshot id")?;
        let d = self.trash_dir();
        fs::create_dir_all(&d).map_err(|e| e.to_string())?;
        fs::rename(&p, d.join(format!("{id}@{}.json", now_ms()))).map_err(|e| e.to_string())?;
        self.forget_latest();
        Ok(())
    }

    /// The newest copy of `id` in the bin.
    fn in_trash(&self, id: &str) -> Option<PathBuf> {
        let rd = fs::read_dir(self.trash_dir()).ok()?;
        let prefix = format!("{id}@");
        rd.flatten()
            .filter_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                let t = n.strip_prefix(&prefix)?.strip_suffix(".json")?.parse::<u64>().ok()?;
                Some((t, e.path()))
            })
            .max_by_key(|x| x.0)
            .map(|x| x.1)
    }

    /// Undo of `trash`.
    pub fn untrash(&self, id: &str) -> Result<(), String> {
        let p = self.snap_path(id).ok_or("Bad snapshot id")?;
        let from = self.in_trash(id).ok_or("That snapshot is no longer in the bin")?;
        fs::rename(&from, &p).map_err(|e| e.to_string())?;
        self.forget_latest();
        Ok(())
    }

    /// Deleted snapshots older than 30 days go for good.
    pub fn empty_old_trash(&self) {
        self.empty_trash_before(now_ms().saturating_sub(TRASH_KEEP_MS));
    }

    /// Removes what was deleted before `cutoff` (ms since 1970). A file
    /// whose name has no time is left alone.
    fn empty_trash_before(&self, cutoff: u64) {
        let Ok(rd) = fs::read_dir(self.trash_dir()) else { return };
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            let t = n.strip_suffix(".json").and_then(|x| x.rsplit_once('@')).and_then(|(_, t)| t.parse::<u64>().ok());
            if t.is_some_and(|t| t < cutoff) {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    /// The newest automatic snapshot (for "Back to how it was"), read from
    /// disk only after a change, not on every view.
    pub fn latest_auto_meta(&self) -> Option<SnapshotMeta> {
        let mut c = self.latest.lock();
        if c.is_none() {
            *c = Some(self.list().into_iter().find(|m| m.name.is_none()));
        }
        c.clone().flatten()
    }

    fn forget_latest(&self) {
        *self.latest.lock() = None;
    }

    pub fn list(&self) -> Vec<SnapshotMeta> {
        let mut out = Vec::new();
        let Ok(rd) = fs::read_dir(self.dir.join("snapshots")) else { return out };
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            if let Some(s) = fs::read(&p).ok().and_then(|b| serde_json::from_slice::<Snapshot>(&b).ok()) {
                out.push(SnapshotMeta { id: s.id, name: s.name, time: s.time, reason: s.reason });
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.time));
        out
    }

    /// Newest automatic snapshot.
    pub fn latest_auto(&self) -> Option<Snapshot> {
        self.list().into_iter().find(|m| m.name.is_none()).and_then(|m| self.load(&m.id).ok())
    }

    /// Saves an automatic snapshot unless nothing changed since the last
    /// one, then prunes. Returns the id when one was written.
    pub fn auto(&self, mut s: Snapshot) -> Option<String> {
        if let Some(last) = self.latest_auto() {
            if last.defaults == s.defaults && last.apps == s.apps && last.cables == s.cables && last.guard == s.guard {
                return None;
            }
        }
        s.id = self.new_id(false);
        s.name = None;
        let id = s.id.clone();
        if let Err(e) = self.save(&s) {
            log::warn!("[audio-guard] snapshot not saved: {e}");
            return None;
        }
        let all: Vec<(String, u64, bool)> = self.list().into_iter().map(|m| (m.id, m.time, m.name.is_some())).collect();
        for gone in prune(&all, now_ms(), AUTO_KEEP, AUTO_MAX_AGE_MS) {
            let _ = self.delete(&gone);
        }
        Some(id)
    }

    // -- log --

    fn log_path(&self) -> PathBuf {
        self.dir.join("log.jsonl")
    }

    pub fn log(&self, e: &LogEntry) {
        let p = self.log_path();
        // The size from the open file (a directory listing can lag on Windows).
        let size = fs::File::open(&p).and_then(|f| f.metadata()).map(|m| m.len()).unwrap_or(0);
        if size > LOG_MAX_BYTES {
            let old = self.dir.join("log.1.jsonl");
            let _ = fs::remove_file(&old);
            if let Err(e) = fs::rename(&p, &old) {
                // Something (a virus scanner) may hold the file: copy, then empty it.
                log::debug!("[audio-guard] log rotate by rename failed: {e}");
                if fs::copy(&p, &old).is_ok() {
                    let _ = fs::File::create(&p);
                }
            }
        }
        if let (Ok(mut f), Ok(line)) = (fs::OpenOptions::new().create(true).append(true).open(&p), serde_json::to_string(e)) {
            let _ = writeln!(f, "{line}");
        }
    }

    /// Newest first, both files.
    pub fn read_log(&self, n: usize) -> Vec<LogEntry> {
        let old = fs::read_to_string(self.dir.join("log.1.jsonl")).unwrap_or_default();
        let cur = fs::read_to_string(self.log_path()).unwrap_or_default();
        parse_log(&format!("{old}{cur}"), n)
    }

    pub fn export_log(&self, to: &Path) -> Result<usize, String> {
        let entries = self.read_log(usize::MAX);
        let text: String = entries.iter().rev().filter_map(|e| serde_json::to_string(e).ok()).map(|l| l + "\n").collect();
        // Whole or not at all; the reason in words when it fails (full disk, read-only folder).
        crate::paths::write_atomic(to, text.as_bytes()).map_err(|e| format!("Lastshot could not write {}: {e}", to.display()))?;
        Ok(entries.len())
    }
}

/// Only plain .json / .jsonl files chosen by the user.
pub fn check_user_path(p: &str, exts: &[&str]) -> Result<PathBuf, String> {
    let path = PathBuf::from(p);
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
    if !path.is_absolute() || !exts.contains(&ext.as_str()) {
        return Err(format!("Pick a .{} file", exts[0]));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        // Tests run in parallel: the counter keeps two tests started in the
        // same millisecond out of each other's folder.
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!("lastshot-guard-test-{}-{}-{n}", std::process::id(), now_ms()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn a_deleted_snapshot_can_be_brought_back() {
        let d = tmp();
        let st = Store::new(d.clone());
        let mut s = snap("20261128-120000-000");
        s.name = Some("Mine".into());
        st.save(&s).unwrap();
        st.trash(&s.id).unwrap();
        assert!(st.list().is_empty(), "the bin is not listed");
        assert!(st.load(&s.id).is_err());
        st.untrash(&s.id).unwrap();
        assert_eq!(st.list().len(), 1);
        assert!(st.untrash(&s.id).is_err());
        st.empty_old_trash();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn the_bin_keeps_a_snapshot_30_days() {
        let d = tmp();
        let st = Store::new(d.clone());
        let mut s = snap("20261129-100000-000");
        s.name = Some("Stream".into());
        st.save(&s).unwrap();
        st.trash(&s.id).unwrap();
        let now = now_ms();
        // 29 days later it can still come back.
        st.empty_trash_before(now + 29 * 24 * 3600 * 1000 - TRASH_KEEP_MS);
        assert!(st.in_trash(&s.id).is_some());
        // 31 days later it is gone for good.
        st.empty_trash_before(now + 31 * 24 * 3600 * 1000 - TRASH_KEEP_MS);
        assert!(st.in_trash(&s.id).is_none());
        assert!(st.untrash(&s.id).is_err());
        // A file with no time in its name is never purged by mistake.
        fs::write(st.trash_dir().join("odd.json"), b"{}").unwrap();
        st.empty_trash_before(u64::MAX);
        assert!(st.trash_dir().join("odd.json").exists());
        let _ = fs::remove_dir_all(&d);
    }

    fn snap(id: &str) -> Snapshot {
        Snapshot { id: id.into(), name: None, time: now_ms(), reason: "test".into(), defaults: vec![], apps: vec![], cables: None, guard: None }
    }

    #[test]
    fn snapshots_round_trip_and_dedupe() {
        let d = tmp();
        let st = Store::new(d.clone());
        let a = st.auto(snap("x")).expect("first is saved");
        assert!(st.auto(snap("y")).is_none(), "identical setup is not saved twice");
        let mut changed = snap("z");
        changed.defaults.push(SnapDefault { flow: 0, role: 0, id: "d".into(), name: "D".into() });
        let b = st.auto(changed).unwrap();
        assert_ne!(a, b);
        let mut named = snap("");
        named.id = st.new_id(true);
        named.name = Some("Gaming".into());
        st.save(&named).unwrap();
        let list = st.list();
        assert_eq!(list.len(), 3);
        assert_eq!(st.load(&named.id).unwrap().name.as_deref(), Some("Gaming"));
        assert!(st.load("../../etc").is_err());
        st.delete(&a).unwrap();
        assert_eq!(st.list().len(), 2);
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn log_rotates() {
        let d = tmp();
        let st = Store::new(d.clone());
        let e = LogEntry { time: 1, kind: "default".into(), what: "x".repeat(8000), from: "a".into(), to: "b".into(), who: Cause::User, action: "logged".into() };
        for _ in 0..160 {
            st.log(&e);
        }
        assert!(d.join("log.1.jsonl").exists());
        assert!(fs::metadata(d.join("log.jsonl")).unwrap().len() <= LOG_MAX_BYTES + 9000);
        assert_eq!(st.read_log(5).len(), 5);
        let out = d.join("export.jsonl");
        assert!(st.export_log(&out).unwrap() > 130);
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn user_paths() {
        assert!(check_user_path(r"C:\x\a.json", &["json"]).is_ok());
        assert!(check_user_path(r"C:\x\a.exe", &["json"]).is_err());
        assert!(check_user_path("a.json", &["json"]).is_err());
    }
}
