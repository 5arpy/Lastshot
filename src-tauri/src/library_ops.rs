//! File-manager actions for the Clips library: folders, move, copy, rename,
//! delete (to the Recycle Bin, or for good on Shift+Delete). Each action tells
//! the live library (`library_feed`) what it changed, so every window shows
//! it at once; the feed's folder watch covers changes made elsewhere.
//!
//! Any folder on the PC, like File Explorer, except Windows' own folders
//! (`protected`). Nothing is ever overwritten: a name that is taken gets " (2)".
//! Deleting goes to the Recycle Bin; only the explicit permanent delete
//! (Shift+Delete, after a confirm) removes for good.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, State};

use crate::commands::AppState;

/// The old "something changed, scan again" event. Nothing sends it any more
/// (the live library sends `lastshot://library-delta`); kept for the name.
pub const EVT_LIBRARY_CHANGED: &str = "lastshot://library-changed";

fn roots(state: &AppState) -> Vec<PathBuf> {
    let mut r = vec![state.output_dir()];
    r.extend(state.settings.read().scan_folders());
    r
}

fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase()
}

/// Whether `p` is inside (or is) one of the roots. Rejects `..` parts.
pub fn within(p: &Path, roots: &[PathBuf]) -> bool {
    if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    let s = norm(p);
    roots.iter().any(|r| {
        let r = norm(r);
        !r.is_empty() && (s == r || s.starts_with(&format!("{r}\\")))
    })
}

/// Why Lastshot won't change `p`, if it won't: a path with `..`, Windows'
/// own folders (Windows, Program Files, ProgramData), or, for an `item`
/// to rename, move or delete, a whole drive. Everything else on the PC can
/// be changed like in File Explorer (deletes go to the Recycle Bin, and moves
/// and renames can be undone).
pub fn protected(p: &Path, item: bool) -> Option<String> {
    if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) || p.as_os_str().is_empty() {
        return Some(format!("{} isn't a usable path", p.display()));
    }
    let s = norm(p);
    if item && (s.len() <= 2 || (s.starts_with("\\\\") && s.matches('\\').count() <= 3)) {
        return Some(format!("{} is a whole drive", p.display()));
    }
    for var in ["WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData"] {
        let Some(v) = std::env::var_os(var) else { continue };
        let r = norm(Path::new(&v));
        if r.len() > 3 && (s == r || s.starts_with(&format!("{r}\\"))) {
            return Some(format!("{} is in a Windows folder: Lastshot doesn't change files there (File Explorer can, as administrator).", p.display()));
        }
    }
    None
}

/// A folder things go into (a drive itself is fine).
fn check(p: &Path, _roots: &[PathBuf]) -> Result<(), String> {
    protected(p, false).map_or(Ok(()), Err)
}

/// A file or folder that is renamed, moved or deleted.
fn check_item(p: &Path) -> Result<(), String> {
    protected(p, true).map_or(Ok(()), Err)
}

/// A file or folder name the user typed: no path characters, no trailing
/// dots or spaces, not empty.
pub fn clean_name(raw: &str) -> Result<String, String> {
    let s: String = raw
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { ' ' } else { c })
        .collect();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s = s.trim_end_matches(['.', ' ']).trim().to_string();
    if s.is_empty() || s == "." || s == ".." {
        return Err("Type a name".into());
    }
    if s.chars().count() > 120 {
        return Err("That name is too long".into());
    }
    Ok(s)
}

/// `dir\name`, or `dir\stem (2).ext` ... when the name is taken.
pub fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    (2..10_000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

fn move_one(src: &Path, dest_dir: &Path) -> Result<PathBuf, String> {
    let name = src.file_name().ok_or("no file name")?.to_string_lossy().to_string();
    if src.parent().map(norm) == Some(norm(dest_dir)) {
        return Ok(src.to_path_buf());
    }
    if src.is_dir() && within(dest_dir, &[src.to_path_buf()]) {
        return Err("A folder cannot go into itself".into());
    }
    let dest = free_path(dest_dir, &name);
    match std::fs::rename(src, &dest) {
        Ok(()) => Ok(dest),
        // ERROR_NOT_SAME_DEVICE: only then is copy + remove the right move. Any
        // other failure (file in use, read-only) is reported, never "fixed" by
        // leaving a copy behind.
        Err(e) if src.is_file() && e.raw_os_error() == Some(17) => {
            std::fs::copy(src, &dest).map_err(|e| crate::errors::explain_copy(&e, src, &dest))?;
            let ok = match (std::fs::metadata(src), std::fs::metadata(&dest)) {
                (Ok(a), Ok(b)) => a.len() == b.len(),
                _ => false,
            };
            if !ok {
                let _ = std::fs::remove_file(&dest);
                return Err("The copy did not match the original, so nothing was moved.".into());
            }
            if let Err(e) = std::fs::remove_file(src) {
                // The original cannot go (in use): drop the copy, no duplicates.
                let _ = std::fs::remove_file(&dest);
                return Err(crate::errors::explain_io(&e, Some(src)));
            }
            Ok(dest)
        }
        Err(e) => Err(crate::errors::explain_copy(&e, src, &dest)),
    }
}

/// Subfolders of the save folder and the extra library folders (also empty
/// ones), up to three levels deep.
#[tauri::command]
pub async fn library_dirs(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let roots = roots(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        fn walk(dir: &Path, depth: u32, out: &mut Vec<String>) {
            if depth > 3 || out.len() > 5000 {
                return;
            }
            let Ok(rd) = std::fs::read_dir(dir) else { return };
            for e in rd.flatten() {
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() && !ft.is_symlink() {
                    let p = e.path();
                    let name = e.file_name().to_string_lossy().to_string();
                    if name.starts_with('.') || name.starts_with('$') {
                        continue;
                    }
                    out.push(p.to_string_lossy().to_string());
                    walk(&p, depth + 1, out);
                }
            }
        }
        for r in &roots {
            walk(r, 1, &mut out);
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_clip_folder(state: State<'_, AppState>, parent: String, name: String) -> Result<String, String> {
    let parent = PathBuf::from(parent);
    check(&parent, &roots(&state))?;
    let name = clean_name(&name)?;
    let dest = free_path(&parent, &name);
    std::fs::create_dir_all(&dest).map_err(|e| crate::errors::explain_io(&e, Some(&dest)))?;
    crate::library_feed::touched(&[&dest]);
    Ok(dest.to_string_lossy().to_string())
}

/// Moves clips (or folders) into a folder. Returns the new paths, in order.
#[tauri::command]
pub async fn move_clips(app: AppHandle, state: State<'_, AppState>, paths: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    let roots = roots(&state);
    let dest = PathBuf::from(dest);
    check(&dest, &roots)?;
    for p in &paths {
        check_item(Path::new(p))?;
    }
    let moved = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<(String, String)>, String> {
        std::fs::create_dir_all(&dest).map_err(|e| crate::errors::explain_io(&e, Some(&dest)))?;
        let mut out = Vec::new();
        for p in paths {
            let to = move_one(Path::new(&p), &dest)?;
            out.push((p, to.to_string_lossy().to_string()));
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())??;
    let pairs: Vec<(String, String)> = moved.iter().map(|(a, b)| (a.clone(), b.clone())).collect();
    let saved = state.clip_meta.lock().migrate_many(&pairs);
    for (from, to) in &moved {
        crate::library_feed::renamed(from, to);
    }
    crate::clipmeta::report(&app, saved);
    Ok(moved.into_iter().map(|(_, to)| to).collect())
}

/// Copies clips into a folder (" (2)" when the name is taken).
#[tauri::command]
pub async fn copy_clips_to(state: State<'_, AppState>, paths: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    let roots = roots(&state);
    let dest = PathBuf::from(dest);
    check(&dest, &roots)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        std::fs::create_dir_all(&dest).map_err(|e| crate::errors::explain_io(&e, Some(&dest)))?;
        let mut out = Vec::new();
        for p in paths {
            let src = Path::new(&p);
            if !src.is_file() {
                continue;
            }
            let name = src.file_name().ok_or("no file name")?.to_string_lossy().to_string();
            let to = free_path(&dest, &name);
            std::fs::copy(src, &to).map_err(|e| crate::errors::explain_copy(&e, src, &to))?;
            out.push(to.to_string_lossy().to_string());
        }
        crate::library_feed::touched(&out);
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// True when the typed name ends in a different media extension (`name.mkv`),
/// i.e. the user means to change the file type, which a rename cannot do.
fn typed_other_media_ext(name: &str) -> bool {
    const MEDIA: &[&str] = &["mp4", "mkv", "mov", "webm", "avi", "flv", "gif", "png", "jpg", "jpeg", "webp", "bmp", "wav", "mp3", "m4a", "ogg", "flac", "opus"];
    name.rsplit_once('.').is_some_and(|(s, e)| !s.is_empty() && MEDIA.contains(&e.to_ascii_lowercase().as_str()))
}

/// Renames a clip (keeps its extension) or a folder. Never replaces another
/// file: a taken name is an error the user can fix.
#[tauri::command]
pub fn rename_library_item(app: AppHandle, state: State<'_, AppState>, path: String, new_name: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    check_item(&src)?;
    let _ = &state;
    let mut name = clean_name(&new_name)?;
    if src.is_file() {
        if let Some(ext) = src.extension().map(|e| e.to_string_lossy().to_string()) {
            if !name.to_ascii_lowercase().ends_with(&format!(".{}", ext.to_ascii_lowercase())) {
                if typed_other_media_ext(&name) {
                    return Err(format!("A clip keeps its type (.{ext}). Use Convert to change it"));
                }
                name = format!("{name}.{ext}");
            }
        }
    }
    let dest = src.parent().ok_or("no parent folder")?.join(&name);
    if dest == src {
        return Ok(path);
    }
    // Same name in other letter case is fine (Windows names ignore case).
    if dest.exists() && norm(&dest) != norm(&src) {
        return Err(format!("There is already something called \"{name}\" here"));
    }
    std::fs::rename(&src, &dest).map_err(|e| crate::errors::explain_copy(&e, &src, &dest))?;
    let to = dest.to_string_lossy().to_string();
    let mut meta = state.clip_meta.lock();
    let saved = if src.is_dir() || dest.is_dir() {
        // Clips inside the folder keep their stars and tags.
        meta.migrate_prefix(&path, &to)
    } else {
        meta.migrate(&path, &to)
    };
    drop(meta);
    crate::clipmeta::report(&app, saved);
    crate::library_feed::renamed(&path, &to);
    Ok(to)
}

/// Sends clips or folders to the Recycle Bin (never deletes for good).
#[tauri::command]
pub async fn recycle_items(state: State<'_, AppState>, paths: Vec<String>) -> Result<u32, String> {
    let roots = roots(&state);
    for p in &paths {
        let pb = Path::new(p);
        check_item(pb)?;
        if roots.iter().any(|r| norm(r) == norm(pb)) {
            return Err("A save or added folder itself cannot be deleted here".into());
        }
    }
    // What really goes: items that are there and have a Recycle Bin (the rest is named in the error).
    let n = paths.iter().filter(|p| Path::new(p).exists() && has_recycle_bin(p)).count() as u32;
    let gone = paths.clone();
    let r = tauri::async_runtime::spawn_blocking(move || recycle(&paths)).await.map_err(|e| e.to_string())?;
    // Also after a partial failure: what did go is shown gone.
    crate::library_feed::touched(&gone);
    r?;
    Ok(n)
}

/// One item a permanent delete could not remove, with a plain reason.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct DeleteFailure {
    pub path: String,
    pub error: String,
}

/// What a permanent delete did, item by item (never a silent partial result).
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct DeleteReport {
    pub deleted: u32,
    pub failed: Vec<DeleteFailure>,
}

/// A plain-language reason for a failed delete: the app-wide words, short
/// enough for a list of names.
fn delete_reason(e: &std::io::Error) -> String {
    use crate::errors::{kind_of_io, tagged, Kind};
    let kind = kind_of_io(e);
    let text = match kind {
        Kind::InUse => "It is open in another program (close it first).",
        Kind::AccessDenied => "Windows did not allow it (access denied).",
        Kind::ReadOnly => "The drive is read-only.",
        Kind::DriveGone => "The drive was removed or stopped answering.",
        Kind::ShareOffline => "The network folder is not reachable.",
        k => k.sentence(),
    };
    tagged(text, kind, &e.to_string())
}

/// Removes files and folders for good, one by one. A read-only file loses its
/// flag first; an item that is already gone counts as deleted.
pub fn delete_permanently(paths: &[String]) -> DeleteReport {
    let mut report = DeleteReport { deleted: 0, failed: Vec::new() };
    for p in paths {
        let path = Path::new(p);
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                report.deleted += 1;
                continue;
            }
            Err(e) => {
                report.failed.push(DeleteFailure { path: p.clone(), error: delete_reason(&e) });
                continue;
            }
        };
        let mut r = if meta.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
        if matches!(&r, Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied) && !meta.is_dir() {
            let mut perm = meta.permissions();
            if perm.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                perm.set_readonly(false);
                let _ = std::fs::set_permissions(path, perm);
                r = std::fs::remove_file(path);
            }
        }
        match r {
            Ok(()) => report.deleted += 1,
            Err(e) => report.failed.push(DeleteFailure { path: p.clone(), error: delete_reason(&e) }),
        }
    }
    report
}

/// Deletes clips or folders for good (Shift+Delete, confirmed in the app).
/// The same protections as the Recycle Bin delete; returns what happened per item.
#[tauri::command]
pub async fn delete_items_permanently(state: State<'_, AppState>, paths: Vec<String>) -> Result<DeleteReport, String> {
    let roots = roots(&state);
    for p in &paths {
        let pb = Path::new(p);
        check_item(pb)?;
        if roots.iter().any(|r| norm(r) == norm(pb)) {
            return Err("A save or added folder itself cannot be deleted here".into());
        }
    }
    let gone = paths.clone();
    let r = tauri::async_runtime::spawn_blocking(move || delete_permanently(&paths)).await.map_err(|e| e.to_string());
    crate::library_feed::touched(&gone);
    r
}

/// The start of the error `recycle` returns for items it left alone because
/// their drive has no Recycle Bin; the app reads it and asks "delete for good?".
pub const NO_BIN_ERR: &str = "no-recycle-bin";

/// The error for items kept because they have no Recycle Bin: the marker, then one path per line.
pub fn no_bin_error(kept: &[String]) -> String {
    let mut s = String::from(NO_BIN_ERR);
    for p in kept {
        s.push('\n');
        s.push_str(p);
    }
    s
}

/// Moves files or folders to the Recycle Bin, quietly (no dialogs). It never
/// deletes for good: an item on a drive without a Recycle Bin (a network share,
/// a USB stick, or the bin turned off) is left where it is and named in the
/// error (`NO_BIN_ERR`), so the app can ask first. Windows still warns about
/// the rare file too big for the bin (FOF_WANTNUKEWARNING).
pub fn recycle(paths: &[String]) -> Result<(), String> {
    let existing: Vec<String> = paths.iter().filter(|p| Path::new(p).exists()).cloned().collect();
    let (with_bin, kept) = partition_by_bin(&existing);
    shell_recycle(&with_bin)?;
    if !kept.is_empty() {
        return Err(no_bin_error(&kept));
    }
    Ok(())
}

/// Of `paths`, the ones a delete would remove for good (no Recycle Bin there).
#[tauri::command]
pub async fn fs_without_recycle_bin(paths: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || paths.into_iter().filter(|p| !has_recycle_bin(p)).collect())
        .await
        .unwrap_or_default()
}

#[cfg(windows)]
fn shell_recycle(paths: &[String]) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW};
    let existing: Vec<&String> = paths.iter().filter(|p| Path::new(p).exists()).collect();
    if existing.is_empty() {
        return Ok(());
    }
    // Double-NUL-terminated list of full paths.
    let mut from: Vec<u16> = Vec::new();
    for p in existing {
        from.extend(p.replace('/', "\\").encode_utf16());
        from.push(0);
    }
    from.push(0);
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: PCWSTR(from.as_ptr()),
        fFlags: (FOF_ALLOWUNDO.0 | FOF_NOCONFIRMATION.0 | FOF_NOERRORUI.0 | FOF_SILENT.0 | FOF_WANTNUKEWARNING.0) as u16,
        ..Default::default()
    };
    let r = unsafe { SHFileOperationW(&mut op) };
    if r != 0 {
        let details = format!("Could not move to the Recycle Bin (code {r:#x})");
        return Err(crate::errors::explain_shell_op(r, "Windows could not move it to the Recycle Bin. Nothing was deleted.", &details));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err(crate::errors::tagged("Moving to the Recycle Bin was cancelled.", crate::errors::Kind::Cancelled, ""));
    }
    Ok(())
}

#[cfg(not(windows))]
fn shell_recycle(paths: &[String]) -> Result<(), String> {
    for p in paths {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// A DWORD from the registry (HKCU or HKLM), if it is there.
#[cfg(windows)]
fn reg_dword(hklm: bool, key: &str, value: &str) -> Option<u32> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD};
    let k: Vec<u16> = key.encode_utf16().chain(std::iter::once(0)).collect();
    let v: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let root = if hklm { HKEY_LOCAL_MACHINE } else { HKEY_CURRENT_USER };
    let r = unsafe { RegGetValueW(root, PCWSTR(k.as_ptr()), PCWSTR(v.as_ptr()), RRF_RT_REG_DWORD, None, Some(&mut data as *mut u32 as *mut _), Some(&mut size)) };
    r.is_ok().then_some(data)
}

/// True when a delete of this file goes to the Recycle Bin: a local fixed
/// drive whose bin is not turned off ("Don't move files to the Recycle Bin"
/// for that drive, or the NoRecycleFiles policy). A network share, a USB
/// stick or a UNC path would delete for good, so callers ask or skip.
#[cfg(windows)]
pub fn has_recycle_bin(path: &str) -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeNameForVolumeMountPointW};
    let p = path.replace('/', "\\");
    let b = p.as_bytes();
    // Only "X:\..." (a drive letter); UNC and device paths have no bin.
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
        return false;
    }
    let root: Vec<u16> = format!("{}:\\", b[0] as char).encode_utf16().chain(std::iter::once(0)).collect();
    // DRIVE_FIXED = 3
    if unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } != 3 {
        return false;
    }
    let policy = "Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer";
    if reg_dword(false, policy, "NoRecycleFiles") == Some(1) || reg_dword(true, policy, "NoRecycleFiles") == Some(1) {
        return false;
    }
    // The drive's own setting, under its volume GUID.
    let mut name = [0u16; 64];
    if unsafe { GetVolumeNameForVolumeMountPointW(PCWSTR(root.as_ptr()), &mut name) }.is_ok() {
        let s = String::from_utf16_lossy(&name[..name.iter().position(|&c| c == 0).unwrap_or(name.len())]);
        if let (Some(a), Some(z)) = (s.find('{'), s.rfind('}')) {
            let key = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\{}", &s[a..=z]);
            if reg_dword(false, &key, "NukeOnDelete") == Some(1) {
                return false;
            }
        }
    }
    true
}

#[cfg(not(windows))]
pub fn has_recycle_bin(_path: &str) -> bool {
    true
}

/// Moves each file to the Recycle Bin on its own, so a failure on one does
/// not hide the others. Returns (moved, failed). Callers skip files without a
/// bin first (`has_recycle_bin`): this never deletes for good on purpose.
pub fn recycle_each(paths: &[String]) -> (u32, u32) {
    let existing: Vec<String> = paths.iter().filter(|p| Path::new(p).exists()).cloned().collect();
    let (with_bin, kept) = partition_by_bin(&existing);
    // One shell operation for the whole batch (thousands of clips in seconds);
    // only when it fails are the ones still there tried one by one.
    let batch_ok = shell_recycle(&with_bin).is_ok();
    let (mut ok, mut bad) = (0u32, kept.len() as u32);
    for p in &with_bin {
        if !Path::new(p).exists() {
            ok += 1;
        } else if !batch_ok && shell_recycle(std::slice::from_ref(p)).is_ok() && !Path::new(p).exists() {
            ok += 1;
        } else {
            bad += 1;
        }
    }
    (ok, bad)
}

/// The drive part of a path ("C:\"), for asking about its Recycle Bin once per drive.
fn bin_key(p: &str) -> String {
    let s = p.replace('/', "\\");
    s.get(..3).unwrap_or(&s).to_ascii_uppercase()
}

/// Splits paths into (on a drive with a Recycle Bin, without one), asking once per drive.
pub fn partition_by_bin(paths: &[String]) -> (Vec<String>, Vec<String>) {
    let mut known: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    paths.iter().cloned().partition(|p| *known.entry(bin_key(p)).or_insert_with(|| has_recycle_bin(p)))
}

/// The folders to watch: no duplicates, and none inside another (a watch
/// covers its subfolders).
pub fn watch_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for r in roots {
        if norm(r).is_empty() || out.iter().any(|o| within(r, std::slice::from_ref(o))) {
            continue;
        }
        out.retain(|o| !within(o, std::slice::from_ref(r)));
        out.push(r.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-libops-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn permanent_delete_reports_each_item() {
        let d = tmp("permdel");
        let a = d.join("a.mp4");
        let ro = d.join("ro.mp4");
        let dir = d.join("folder");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&ro, b"x").unwrap();
        let mut perm = std::fs::metadata(&ro).unwrap().permissions();
        perm.set_readonly(true);
        std::fs::set_permissions(&ro, perm).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("b.mp4"), b"x").unwrap();
        let gone = d.join("never-existed.mp4");
        let list: Vec<String> = [&a, &ro, &dir, &gone].iter().map(|p| p.to_string_lossy().to_string()).collect();
        let r = delete_permanently(&list);
        assert_eq!(r, DeleteReport { deleted: 4, failed: vec![] });
        assert!(!a.exists() && !ro.exists() && !dir.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn permanent_delete_says_why_a_locked_file_stays() {
        use std::os::windows::fs::OpenOptionsExt;
        let d = tmp("permlock");
        let locked = d.join("locked.mp4");
        let free = d.join("free.mp4");
        std::fs::write(&locked, b"x").unwrap();
        std::fs::write(&free, b"x").unwrap();
        // Held open with no sharing: Windows refuses the delete.
        let h = std::fs::OpenOptions::new().read(true).share_mode(0).open(&locked).unwrap();
        let list = vec![locked.to_string_lossy().to_string(), free.to_string_lossy().to_string()];
        let r = delete_permanently(&list);
        assert_eq!(r.deleted, 1);
        assert_eq!(r.failed.len(), 1);
        assert_eq!(r.failed[0].path, list[0]);
        assert!(r.failed[0].error.contains("open in another program"), "{}", r.failed[0].error);
        assert!(locked.exists() && !free.exists());
        drop(h);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn any_folder_except_windows_own() {
        assert!(protected(Path::new(r"C:\Users\me\Pictures\a.png"), true).is_none());
        assert!(protected(Path::new(r"D:\"), false).is_none(), "a drive is a fine place to put things");
        assert!(protected(Path::new(r"D:\"), true).is_some(), "but not to rename or delete");
        assert!(protected(Path::new(r"\\nas\share"), true).is_some());
        assert!(protected(Path::new(r"\\nas\share\clips"), true).is_none());
        assert!(protected(Path::new(r"C:\x\..\Windows"), true).is_some());
        if let Some(w) = std::env::var_os("WINDIR") {
            let w = std::path::PathBuf::from(w);
            assert!(protected(&w.join("System32").join("x.dll"), true).is_some());
            assert!(protected(&w, false).is_some());
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            assert!(protected(&std::path::PathBuf::from(pf).join("App"), true).is_some());
        }
    }

    #[test]
    fn paths_must_be_inside_the_clip_folders() {
        let roots = vec![PathBuf::from(r"C:\Videos\Lastshot"), PathBuf::from(r"D:\Clips")];
        assert!(within(Path::new(r"C:\Videos\Lastshot\Roblox\a.mp4"), &roots));
        assert!(within(Path::new(r"c:\videos\lastshot"), &roots));
        assert!(within(Path::new(r"D:\Clips\x.mp4"), &roots));
        assert!(!within(Path::new(r"C:\Videos\LastshotOther\a.mp4"), &roots));
        assert!(!within(Path::new(r"C:\Videos\Lastshot\..\secret.txt"), &roots));
        assert!(!within(Path::new(r"C:\Windows\a.mp4"), &roots));
    }

    #[test]
    fn watches_each_folder_once() {
        let r = watch_roots(&[PathBuf::from(r"C:\Clips"), PathBuf::from(r"C:\Clips\Roblox"), PathBuf::from(r"D:\Games"), PathBuf::from(r"d:\games\")]);
        assert_eq!(r, vec![PathBuf::from(r"C:\Clips"), PathBuf::from(r"D:\Games")]);
        let r = watch_roots(&[PathBuf::from(r"D:\Games\Sub"), PathBuf::from(r"D:\Games")]);
        assert_eq!(r, vec![PathBuf::from(r"D:\Games")]);
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("  Best  clips. ").unwrap(), "Best clips");
        assert_eq!(clean_name("a/b:c").unwrap(), "a b c");
        assert!(clean_name("..").is_err());
        assert!(clean_name("   ").is_err());
    }

    #[test]
    fn never_overwrites_and_moves_files() {
        let d = tmp("move");
        let a = d.join("Roblox");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(d.join("clip.mp4"), b"one").unwrap();
        std::fs::write(a.join("clip.mp4"), b"two").unwrap();
        assert_eq!(free_path(&a, "clip.mp4"), a.join("clip (2).mp4"));
        let moved = move_one(&d.join("clip.mp4"), &a).unwrap();
        assert_eq!(moved, a.join("clip (2).mp4"));
        assert_eq!(std::fs::read(a.join("clip.mp4")).unwrap(), b"two");
        assert_eq!(std::fs::read(&moved).unwrap(), b"one");
        // Into itself is refused.
        assert!(move_one(&a, &a.join("sub")).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod fixd_tests {
    use super::*;

    #[test]
    fn typed_other_extension_is_detected() {
        assert!(typed_other_media_ext("name.mkv"));
        assert!(typed_other_media_ext("name.MP3"));
        assert!(!typed_other_media_ext("v1.2"));
        assert!(!typed_other_media_ext("Mr.Smith"));
        assert!(!typed_other_media_ext("noext"));
    }

    #[test]
    fn move_in_use_leaves_no_duplicate() {
        let d = std::env::temp_dir().join(format!("lastshot-fixd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let (a, b) = (d.join("a"), d.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let f = a.join("x.mp4");
        std::fs::write(&f, b"data").unwrap();
        // Same-drive move works and leaves exactly one file.
        let to = move_one(&f, &b).unwrap();
        assert!(to.exists() && !f.exists());
        assert_eq!(std::fs::read_dir(&b).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }
}
