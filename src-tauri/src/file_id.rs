//! A file's identity that survives a rename or a move on the same volume:
//! the volume serial plus the 128-bit file id (NTFS, ReFS). The viewer asks
//! it lazily for the file on show, so a rename in File Explorer (or in the
//! Folder tab) keeps the slot, the place and the play state.
//!
//! None (never an error) on FAT / exFAT (their ids change on a rename), on
//! network drives (ids there are not stable), for cloud placeholders (never
//! recalled), and for anything that cannot be opened. The caller then falls
//! back to size and modified time.

use std::path::Path;

/// At most this many per call (the viewer asks for a file and a few new names).
const MAX_PER_CALL: usize = 256;

#[tauri::command]
pub async fn file_ids(paths: Vec<String>) -> Vec<Option<String>> {
    let paths: Vec<String> = paths.into_iter().take(MAX_PER_CALL).collect();
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| id_of(Path::new(p))).collect())
        .await
        .unwrap_or_default()
}

/// The id as "volume-fileid" in hex, or None (see the module note).
#[cfg(windows)]
pub fn id_of(p: &Path) -> Option<String> {
    use std::os::windows::fs::MetadataExt;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FileIdInfo, GetDriveTypeW, GetFileInformationByHandleEx, GetVolumeInformationByHandleW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_NO_RECALL, FILE_ID_INFO,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    let s = p.to_string_lossy();
    // A share (\\server\...) or a mapped network drive: no stable ids.
    if s.starts_with("\\\\") || s.starts_with("//") {
        return None;
    }
    let root: String = s.chars().take(3).collect();
    if root.len() == 3 && unsafe { GetDriveTypeW(&HSTRING::from(root.as_str())) } == 4 {
        return None;
    }
    let attrs = std::fs::symlink_metadata(p).ok()?.file_attributes();
    if crate::media_facts::is_placeholder(attrs) {
        return None;
    }
    unsafe {
        let h = CreateFileW(
            &HSTRING::from(p.as_os_str()),
            FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_NO_RECALL,
            HANDLE::default(),
        )
        .ok()?;
        let out = (|| {
            let mut fs_name = [0u16; 32];
            GetVolumeInformationByHandleW(h, None, None, None, None, Some(&mut fs_name[..])).ok()?;
            let n = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
            let fs = String::from_utf16_lossy(&fs_name[..n]).to_ascii_uppercase();
            if fs != "NTFS" && fs != "REFS" {
                return None;
            }
            let mut info = FILE_ID_INFO::default();
            GetFileInformationByHandleEx(h, FileIdInfo, &mut info as *mut FILE_ID_INFO as *mut core::ffi::c_void, std::mem::size_of::<FILE_ID_INFO>() as u32).ok()?;
            Some(format_id(info.VolumeSerialNumber, &info.FileId.Identifier))
        })();
        let _ = CloseHandle(h);
        out
    }
}

#[cfg(not(windows))]
pub fn id_of(_p: &Path) -> Option<String> {
    None
}

fn format_id(volume: u64, id: &[u8; 16]) -> String {
    let mut s = format!("{volume:016x}-");
    for b in id.iter().rev() {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_id_reads_as_volume_then_id() {
        let mut id = [0u8; 16];
        id[0] = 0xab;
        id[15] = 0x01;
        assert_eq!(format_id(0x1234, &id), "0000000000001234-010000000000000000000000000000ab");
    }

    #[test]
    fn a_missing_file_or_a_share_has_no_id() {
        assert_eq!(id_of(Path::new("C:\\no\\such\\file-lastshot.mp4")), None);
        assert_eq!(id_of(Path::new("\\\\server\\share\\a.mp4")), None);
    }

    /// On an NTFS temp folder: a rename keeps the id, another file has another one.
    #[cfg(windows)]
    #[test]
    fn a_rename_keeps_the_id_on_ntfs() {
        let dir = std::env::temp_dir().join(format!("lastshot-fileid-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.mp4");
        let b = dir.join("b.mp4");
        let c = dir.join("c.mp4");
        std::fs::write(&a, b"one").unwrap();
        std::fs::write(&c, b"two").unwrap();
        let before = id_of(&a);
        std::fs::rename(&a, &b).unwrap();
        let after = id_of(&b);
        let other = id_of(&c);
        let _ = std::fs::remove_dir_all(&dir);
        // A temp folder on FAT (or a test box without NTFS) has no ids: nothing to compare.
        if before.is_none() {
            return;
        }
        assert_eq!(before, after);
        assert_ne!(before, other);
    }
}
