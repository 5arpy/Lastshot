//! The text tab's side: plain-text and code files opened inside Lastshot
//! (the open router, `src/lib/openRouter.ts`), and PDFs shown by WebView2's
//! own viewer.
//!
//! - A file up to 2 MB is edited and saved in place (one atomic write, no
//!   `.bak` beside the user's file, a change from outside is noticed first).
//! - A bigger one opens read-only and fast: only the first 4 MB are read.
//! - Only UTF-8 (with or without a BOM) is edited, so saving never damages
//!   a file; UTF-16 is decoded for viewing, other encodings show as best
//!   they can with a note. A file that is binary is not shown as text.
//! - Line endings (CRLF or LF) and the BOM are kept on save.

use serde::Serialize;
use std::path::{Path, PathBuf};

/// Up to this size a file can be edited here.
pub const EDIT_MAX: u64 = 2 * 1024 * 1024;
/// Of a bigger file, only this much is read (read-only).
pub const VIEW_MAX: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub text: String,
    /// The whole file's size on disk.
    pub bytes: u64,
    pub modified_ms: i64,
    /// Not editable here (too big, not UTF-8, or a read-only file); `note` says why.
    pub readonly: bool,
    /// Only the start of the file is shown.
    pub truncated: bool,
    pub crlf: bool,
    pub bom: bool,
    pub note: String,
}

fn mtime_ms(p: &Path) -> i64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn absolute(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path.trim());
    if !p.is_absolute() || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err("Not a full path to a file.".into());
    }
    Ok(p)
}

/// Decodes the bytes of a text file for the tab: (text, editable, note).
pub fn decode(bytes: &[u8], cut: bool) -> Result<(String, bool, bool, String), String> {
    // (text, editable, bom, note)
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        let le = bytes[0] == 0xFF;
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).collect();
        return Ok((String::from_utf16_lossy(&units), false, false, "UTF-16 file: shown for reading. Open it in another editor to change it.".into()));
    }
    let (body, bom) = match bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        Some(rest) => (rest, true),
        None => (bytes, false),
    };
    if body.iter().take(8192).any(|b| *b == 0) {
        return Err("This looks like a binary file, not text.".into());
    }
    match std::str::from_utf8(body) {
        Ok(s) => Ok((s.to_string(), !cut, bom, String::new())),
        // A cut that fell inside a character is still UTF-8 up to there.
        Err(e) if cut && e.error_len().is_none() => Ok((String::from_utf8_lossy(&body[..e.valid_up_to()]).to_string(), false, bom, String::new())),
        Err(_) => Ok((String::from_utf8_lossy(body).to_string(), false, bom, "Not a UTF-8 file: shown for reading, so saving cannot damage it.".into())),
    }
}

pub fn read(path: &str) -> Result<TextFile, String> {
    let p = absolute(path)?;
    let meta = std::fs::metadata(&p).map_err(|_| "This file is not there any more.".to_string())?;
    if meta.is_dir() {
        return Err("This is a folder.".into());
    }
    let len = meta.len();
    let cut = len > VIEW_MAX;
    let bytes = {
        use std::io::Read;
        let mut f = std::fs::File::open(&p).map_err(|e| format!("This file could not be opened ({e}). Is it open in another app?"))?;
        let mut buf = Vec::with_capacity(len.min(VIEW_MAX) as usize);
        f.by_ref().take(VIEW_MAX).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        buf
    };
    let (raw, editable, bom, mut note) = decode(&bytes, cut)?;
    let big = len > EDIT_MAX;
    if cut {
        note = format!("Only the first {} MB of this {} MB file are shown, read-only.", VIEW_MAX / (1024 * 1024), len / (1024 * 1024));
    } else if big && note.is_empty() {
        note = format!("This file is {} MB: shown read-only so it stays fast.", len / (1024 * 1024));
    }
    let ro_file = meta.permissions().readonly();
    if ro_file && note.is_empty() {
        note = "This file is read-only.".into();
    }
    let crlf_n = raw.matches("\r\n").count();
    let lf_n = raw.matches('\n').count();
    let crlf = crlf_n > 0 && crlf_n * 2 >= lf_n;
    let text = if raw.contains('\r') { raw.replace("\r\n", "\n") } else { raw };
    Ok(TextFile { text, bytes: len, modified_ms: mtime_ms(&p), readonly: !editable || big || ro_file, truncated: cut, crlf, bom, note })
}

/// Saves the edited text back to the same file. `base_ms`: the change time the
/// tab last saw; a file that changed on disk since answers `CHANGED` (unless `force`).
pub fn write(path: &str, text: &str, base_ms: Option<i64>, crlf: bool, bom: bool, force: bool) -> Result<i64, String> {
    let p = absolute(path)?;
    if !p.is_file() {
        return Err("This file is not there any more, so it was not saved.".into());
    }
    if text.len() as u64 > EDIT_MAX * 2 {
        return Err("This text is too big to save here.".into());
    }
    if !force && base_ms.is_some_and(|b| mtime_ms(&p) != b) {
        return Err("CHANGED".into());
    }
    let mut out: Vec<u8> = Vec::with_capacity(text.len() + 16);
    if bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    if crlf {
        out.extend_from_slice(text.replace("\r\n", "\n").replace('\n', "\r\n").as_bytes());
    } else {
        out.extend_from_slice(text.as_bytes());
    }
    crate::paths::write_atomic(&p, &out).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => "Windows did not allow saving here (the file is read-only or protected).".to_string(),
        _ => format!("Could not save: {e}"),
    })?;
    Ok(mtime_ms(&p))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn text_read(path: String) -> Result<TextFile, String> {
    blocking(move || read(&path)).await?
}

#[tauri::command]
pub async fn text_write(path: String, text: String, base_ms: Option<i64>, crlf: Option<bool>, bom: Option<bool>, force: Option<bool>) -> Result<i64, String> {
    blocking(move || write(&path, &text, base_ms, crlf.unwrap_or(false), bom.unwrap_or(false), force.unwrap_or(false))).await?
}

#[tauri::command]
pub async fn text_stat_time(path: String) -> Result<i64, String> {
    blocking(move || {
        let p = absolute(&path)?;
        if p.is_file() { Ok(mtime_ms(&p)) } else { Err("This file is not there any more.".to_string()) }
    })
    .await?
}

/// A PDF the user opened in a Lastshot tab: its file may be shown by the
/// webview (the asset protocol), this one file only.
#[tauri::command]
pub fn pdf_allow(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri::Manager;
    let p = absolute(&path)?;
    if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")) || !p.is_file() {
        return Err("Not a PDF file.".into());
    }
    app.asset_protocol_scope().allow_file(&p).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-text-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn reads_and_saves_keeping_line_endings_and_bom() {
        let d = tmp("rw");
        let f = d.join("a.txt");
        std::fs::write(&f, b"\xEF\xBB\xBFone\r\ntwo\r\n").unwrap();
        let p = f.to_string_lossy().to_string();
        let t = read(&p).unwrap();
        assert_eq!(t.text, "one\ntwo\n");
        assert!(t.crlf && t.bom && !t.readonly && !t.truncated);
        write(&p, "one\ntwo\nthree\n", Some(t.modified_ms), t.crlf, t.bom, false).unwrap();
        assert_eq!(std::fs::read(&f).unwrap(), b"\xEF\xBB\xBFone\r\ntwo\r\nthree\r\n");
        // nothing else is left in the folder
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        // a change from outside is noticed
        assert_eq!(write(&p, "x", Some(1), true, true, false).unwrap_err(), "CHANGED");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_big_file_opens_read_only_from_its_start() {
        let d = tmp("big");
        let f = d.join("big.log");
        let line = "2026-12-01 12:00:00 INFO something happened\n";
        let n = (VIEW_MAX as usize / line.len()) + 4000;
        std::fs::write(&f, line.repeat(n)).unwrap();
        let t = read(&f.to_string_lossy()).unwrap();
        assert!(t.readonly && t.truncated);
        assert!(t.text.len() as u64 <= VIEW_MAX && t.text.starts_with("2026-12-01"));
        assert!(t.note.contains("first 4 MB"), "{}", t.note);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_medium_file_is_read_only_but_whole() {
        let d = tmp("mid");
        let f = d.join("mid.json");
        std::fs::write(&f, "x".repeat((EDIT_MAX + 10) as usize)).unwrap();
        let t = read(&f.to_string_lossy()).unwrap();
        assert!(t.readonly && !t.truncated);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn utf16_is_shown_not_edited_and_binary_is_refused() {
        let (t, editable, _, note) = decode(&[0xFF, 0xFE, b'h', 0, b'i', 0], false).unwrap();
        assert_eq!(t, "hi");
        assert!(!editable && note.contains("UTF-16"));
        assert!(decode(b"MZ\x90\x00\x03\x00\x00\x00", false).is_err());
        let (t, editable, _, note) = decode(b"caf\xE9", false).unwrap();
        assert!(t.starts_with("caf") && !editable && note.contains("UTF-8"));
        // a cut inside a multi-byte character keeps what is whole
        let (t, _, _, _) = decode(&"é".as_bytes()[..1], true).unwrap();
        assert_eq!(t, "");
    }

    #[test]
    fn only_full_paths_and_existing_files() {
        assert!(read("relative.txt").is_err());
        assert!(read("C:\\..\\x.txt").is_err());
        assert!(write("C:\\definitely\\not\\there.txt", "x", None, false, false, false).is_err());
    }
}
