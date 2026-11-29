//! Editor projects as files: `Videos\Lastshot\Projects\<name>.lsproj`.
//!
//! A project is a small JSON file (the timeline, its settings and the paths
//! of its media; never the media itself). The editor saves the open project
//! there as you work, so projects survive a reinstall, can be backed up,
//! copied to another PC with the clips, and opened from Explorer.
//!
//! Files are written safely (`paths::save_state`: temp file, then one rename;
//! the previous version stays as `.bak`).

use std::path::{Path, PathBuf};

use serde::Serialize;

/// The file extension (without the dot).
pub const EXT: &str = "lsproj";

/// Where projects are saved: `Videos\Lastshot\Projects`. A test copy keeps
/// them in its own profile.
pub fn projects_dir() -> PathBuf {
    if crate::startup::is_test_instance() {
        return crate::paths::app_data_dir().join("Projects");
    }
    crate::media::recorder::default_output_dir().join("Projects")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFile {
    pub path: String,
    pub name: String,
    /// Last change, ms since 1970.
    pub modified: i64,
    pub bytes: u64,
    /// Length of the edit in seconds (0 when the file cannot be read).
    pub duration: f64,
    /// Clips, pictures and sounds on the timeline (not drawn objects).
    pub clips: usize,
    /// The file of the first video or picture on the timeline: the start list shows its thumbnail.
    pub first_media: Option<String>,
}

/// What the start list shows about a project file: (length, clips, first picture's file).
/// Files over 8 MB (or not JSON) give nothing: listing must stay fast.
pub fn summary(p: &Path) -> (f64, usize, Option<String>) {
    let ok = std::fs::metadata(p).map(|m| m.len() <= 8 * 1024 * 1024).unwrap_or(false);
    let v: Option<serde_json::Value> = if ok { std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()) } else { None };
    let Some(items) = v.as_ref().and_then(|v| v.pointer("/project/tl/items")).and_then(|i| i.as_array()) else {
        return (0.0, 0, None);
    };
    let (mut len, mut clips) = (0.0f64, 0usize);
    let mut first: Option<(f64, String)> = None;
    for it in items {
        let kind = it.get("kind").and_then(|k| k.as_str()).unwrap_or("");
        if kind == "shape" {
            continue;
        }
        let start = it.get("start").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let dur = it.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0);
        len = len.max(start + dur);
        clips += 1;
        if let Some(path) = it.get("path").and_then(|x| x.as_str()) {
            if matches!(kind, "video" | "image") && !path.starts_with("blob:") && first.as_ref().map_or(true, |(s, _)| start < *s) {
                first = Some((start, path.to_string()));
            }
        }
    }
    (len, clips, first.map(|(_, p)| p))
}

/// A file name for `name`: Windows-safe, never empty, at most 80 characters.
pub fn safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = trimmed.trim_matches(|c: char| c == '.' || c == ' ');
    let mut out: String = trimmed.chars().take(80).collect();
    if out.is_empty() {
        out = "Project".into();
    }
    // Names Windows keeps for devices.
    let upper = out.to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str())
        || ((upper.starts_with("COM") || upper.starts_with("LPT")) && upper.len() == 4 && upper.as_bytes()[3].is_ascii_digit());
    if reserved {
        out.push('_');
    }
    out
}

/// `dir\<name>.lsproj`, or `<name> (2).lsproj`, ... when taken by another file.
pub fn unique_path(dir: &Path, name: &str, mine: Option<&Path>) -> PathBuf {
    let base = safe_name(name);
    let mut p = dir.join(format!("{base}.{EXT}"));
    let mut n = 2;
    while p.exists() && mine.map_or(true, |m| !same(m, &p)) {
        p = dir.join(format!("{base} ({n}).{EXT}"));
        n += 1;
    }
    p
}

fn same(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase().replace('/', "\\") == b.to_string_lossy().to_lowercase().replace('/', "\\")
}

fn is_project(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXT))
}

fn info(p: &Path) -> Option<ProjectFile> {
    let m = std::fs::metadata(p).ok()?;
    if !m.is_file() {
        return None;
    }
    let modified = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let (duration, clips, first_media) = summary(p);
    Some(ProjectFile {
        duration,
        clips,
        first_media,
        path: p.to_string_lossy().to_string(),
        name: p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        modified,
        bytes: m.len(),
    })
}

/// Project files in `dir`, newest first.
pub fn list_in(dir: &Path) -> Vec<ProjectFile> {
    let mut out: Vec<ProjectFile> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| is_project(p)).filter_map(|p| info(&p)).collect())
        .unwrap_or_default();
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

/// Saves `json` as the project `name`. `path`: the file it already has (it is
/// renamed when the name changed); none = a new file in the projects folder.
/// Returns the file's path.
pub fn write(path: Option<&Path>, name: &str, json: &str) -> Result<PathBuf, String> {
    if serde_json::from_str::<serde_json::Value>(json).is_err() {
        return Err("not a project".into());
    }
    let dir = match path.and_then(|p| p.parent()) {
        Some(d) if path.is_some_and(|p| p.exists()) => d.to_path_buf(),
        _ => projects_dir(),
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let wanted = safe_name(name);
    let keep_name = path.is_some_and(|p| p.exists() && p.file_stem().is_some_and(|s| s.to_string_lossy() == wanted));
    let dest = if keep_name {
        path.unwrap().to_path_buf()
    } else {
        unique_path(&dir, name, path)
    };
    crate::paths::save_state(&dest, json.as_bytes()).map_err(|e| e.to_string())?;
    // Renamed: the old file (and its backup) go.
    if let Some(old) = path {
        if !same(old, &dest) && old.exists() {
            let _ = std::fs::remove_file(old);
            let _ = std::fs::remove_file(crate::paths::backup_of(old));
        }
    }
    Ok(dest)
}

// ------------------------------------------------------------ commands
//
// Every command that looks at a disk runs on a blocking thread: the projects
// folder can be on a share that does not answer, and a sync command would
// freeze the window with it.

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn project_dir() -> Result<String, String> {
    blocking(|| {
        let d = projects_dir();
        let _ = std::fs::create_dir_all(&d);
        d.to_string_lossy().to_string()
    })
    .await
}

#[tauri::command]
pub async fn project_list() -> Result<Vec<ProjectFile>, String> {
    blocking(|| list_in(&projects_dir())).await
}

#[tauri::command]
pub async fn project_write(path: Option<String>, name: String, json: String) -> Result<String, String> {
    blocking(move || write(path.as_deref().map(Path::new), &name, &json).map(|p| p.to_string_lossy().to_string())).await?
}

#[tauri::command]
pub async fn project_read(path: String) -> Result<String, String> {
    blocking(move || {
        let p = PathBuf::from(&path);
        if !is_project(&p) {
            return Err("not a Lastshot project (.lsproj)".to_string());
        }
        crate::paths::load_state(&p, |s| serde_json::from_str::<serde_json::Value>(s).ok().map(|_| s.to_string()))
            .ok_or_else(|| format!("could not read {}", p.display()))
    })
    .await?
}

/// Moves a project file to the Recycle Bin (its media stay).
#[tauri::command]
pub async fn project_recycle(path: String) -> Result<(), String> {
    blocking(move || {
        if !is_project(Path::new(&path)) {
            return Err("not a project file".to_string());
        }
        #[cfg(windows)]
        {
            crate::library_ops::recycle(&[path.clone()])?;
            let _ = std::fs::remove_file(crate::paths::backup_of(Path::new(&path)));
            Ok(())
        }
        #[cfg(not(windows))]
        std::fs::remove_file(&path).map_err(|e| e.to_string())
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_names() {
        assert_eq!(safe_name("My edit"), "My edit");
        assert_eq!(safe_name("a/b:c*?"), "a b c");
        assert_eq!(safe_name("   "), "Project");
        assert_eq!(safe_name("..."), "Project");
        assert_eq!(safe_name("con"), "con_");
        assert_eq!(safe_name("COM1"), "COM1_");
        assert_eq!(safe_name(&"x".repeat(200)).len(), 80);
    }

    #[test]
    fn write_rename_and_list() {
        let dir = std::env::temp_dir().join(format!("lastshot-proj-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = dir.join("Edit.lsproj");
        std::fs::write(&first, "{}").unwrap();
        // Same name: the same file.
        let p = write(Some(&first), "Edit", r#"{"a":1}"#).unwrap();
        assert!(same(&p, &first));
        assert_eq!(std::fs::read_to_string(&p).unwrap(), r#"{"a":1}"#);
        // Renamed: a new file, the old one gone.
        let q = write(Some(&p), "Better name", r#"{"a":2}"#).unwrap();
        assert_eq!(q.file_name().unwrap(), "Better name.lsproj");
        assert!(!first.exists());
        // A name another project has: numbered.
        std::fs::write(dir.join("Taken.lsproj"), "{}").unwrap();
        let r = write(Some(&q), "Taken", r#"{"a":3}"#).unwrap();
        assert_eq!(r.file_name().unwrap(), "Taken (2).lsproj");
        assert!(write(Some(&r), "x", "not json").is_err());
        let l = list_in(&dir);
        assert_eq!(l.len(), 2);
        // A real project: length, clip count and the first picture's file.
        let proj = r#"{"project":{"tl":{"items":[{"kind":"audio","start":0,"duration":9,"path":"a.mp3"},{"kind":"video","start":2,"duration":4,"path":"v.mp4"},{"kind":"shape","start":0,"duration":30},{"kind":"image","start":6,"duration":5,"path":"i.png"}]}}}"#;
        std::fs::write(dir.join("Real.lsproj"), proj).unwrap();
        let s = summary(&dir.join("Real.lsproj"));
        assert_eq!((s.0, s.1, s.2.as_deref()), (11.0, 3, Some("v.mp4")));
        assert_eq!(summary(&dir.join("Taken.lsproj")), (0.0, 0, None));
        std::fs::remove_file(dir.join("Real.lsproj")).unwrap();
        assert!(l.iter().any(|f| f.name == "Taken (2)"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
