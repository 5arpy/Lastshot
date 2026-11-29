//! One error model for the whole app (EC1).
//!
//! A failure the user sees is one sentence in plain words: what happened, why
//! when it is known, and what to do next. The raw Windows text (an `os error`
//! number, an HRESULT) is never the headline: it rides along as details, for
//! "Copy details" in a bug report.
//!
//! On the wire an error is still a `String` (every command returns
//! `Result<_, String>`), so nothing that prints one breaks. A message from
//! here carries a second line the front end reads:
//!
//! ```text
//! The drive is full. Free up space, or save to another drive.
//! [disk-full] There is not enough space on the disk. (os error 112)
//! ```
//!
//! `src/lib/errors.ts` parses that line (`friendlyError`) and maps the kind to
//! its words and its one action (Try again, Free up space, Pick another
//! drive...). The sentences below are the same text as there; a test on each
//! side keeps them in step. Windows notifications drop the second line
//! (`plain`), so it never shows raw.

use std::io;
use std::path::Path;

/// What kind of failure it is: decides the words and the action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    DiskFull,
    AccessDenied,
    ReadOnly,
    InUse,
    Missing,
    DriveGone,
    ShareOffline,
    Encoder,
    Gpu,
    DeviceLost,
    TimedOut,
    Cancelled,
    Other,
}

impl Kind {
    /// The name on the wire (the same in `lib/errors.ts`).
    pub fn tag(self) -> &'static str {
        match self {
            Kind::DiskFull => "disk-full",
            Kind::AccessDenied => "access-denied",
            Kind::ReadOnly => "read-only",
            Kind::InUse => "in-use",
            Kind::Missing => "missing",
            Kind::DriveGone => "drive-gone",
            Kind::ShareOffline => "share-offline",
            Kind::Encoder => "encoder",
            Kind::Gpu => "gpu",
            Kind::DeviceLost => "device-lost",
            Kind::TimedOut => "timed-out",
            Kind::Cancelled => "cancelled",
            Kind::Other => "other",
        }
    }

    /// The sentence for the kind when nothing more precise is known.
    /// Keep in step with `SENTENCE` in `src/lib/errors.ts`.
    pub fn sentence(self) -> &'static str {
        match self {
            Kind::DiskFull => "The drive is full. Free up space, or save to another drive.",
            Kind::AccessDenied => "Windows did not let Lastshot do that (access denied). The folder may be protected, or an antivirus may be blocking it.",
            Kind::ReadOnly => "The drive or file is read-only. Save somewhere else, or remove the write protection.",
            Kind::InUse => "Another app is using the file (a player, an editor, antivirus or search indexing). Close it, then try again.",
            Kind::Missing => "It is not there any more (moved, renamed or deleted).",
            Kind::DriveGone => "The drive was removed or stopped answering. Plug it back in, then try again.",
            Kind::ShareOffline => "The network folder is not reachable. Check that the other PC or NAS is on and connected, then try again.",
            Kind::Encoder => "The video encoder stopped working. Try again; if it keeps failing, update the graphics driver or pick another encoder in Settings > Instant replay.",
            Kind::Gpu => "The graphics driver stopped or reset. Lastshot starts capture again by itself; if it keeps happening, update the graphics driver.",
            Kind::DeviceLost => "The device was unplugged or stopped answering. Plug it back in, or pick another one.",
            Kind::TimedOut => "It did not answer in time. Try again.",
            Kind::Cancelled => "Cancelled.",
            Kind::Other => "Something went wrong. Try again; if it keeps happening, Copy details has what to report.",
        }
    }
}

/// A Win32 error code, by meaning.
pub fn kind_of_code(code: i32) -> Option<Kind> {
    Some(match code {
        // ERROR_DISK_FULL, ERROR_HANDLE_DISK_FULL
        112 | 39 => Kind::DiskFull,
        // ERROR_ACCESS_DENIED, ERROR_PRIVILEGE_NOT_HELD, ERROR_VIRUS_INFECTED / _DELETED
        5 | 1314 | 225 | 226 => Kind::AccessDenied,
        // ERROR_WRITE_PROTECT
        19 => Kind::ReadOnly,
        // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION, ERROR_USER_MAPPED_FILE
        32 | 33 | 1224 => Kind::InUse,
        // ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND
        2 | 3 => Kind::Missing,
        // not ready, invalid drive, device not connected, no such device,
        // file invalid (volume gone), device hardware error, I/O device error,
        // the device does not exist
        21 | 15 | 1167 | 55 | 1006 | 483 | 1117 | 433 => Kind::DriveGone,
        // bad net path, net name deleted, unexpected net error, bad net name,
        // remote not listening, network unreachable, host unreachable, no network
        53 | 64 | 59 | 67 | 51 | 1231 | 1232 | 1222 | 1311 => Kind::ShareOffline,
        // ERROR_CANCELLED
        1223 => Kind::Cancelled,
        // ERROR_TIMEOUT, ERROR_SEM_TIMEOUT, WAIT_TIMEOUT, WSAETIMEDOUT
        1460 | 121 | 258 | 10060 => Kind::TimedOut,
        _ => return None,
    })
}

/// An HRESULT, by meaning (Win32 codes wrapped in 0x8007xxxx included).
pub fn kind_of_hresult(hr: u32) -> Option<Kind> {
    if hr & 0xFFFF_0000 == 0x8007_0000 {
        return kind_of_code((hr & 0xFFFF) as i32);
    }
    Some(match hr {
        // DXGI_ERROR_DEVICE_REMOVED, _HUNG, _RESET, _DRIVER_INTERNAL_ERROR
        0x887A_0005 | 0x887A_0006 | 0x887A_0007 | 0x887A_0020 => Kind::Gpu,
        // AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_ENDPOINT_CREATE_FAILED
        0x8889_0004 | 0x8889_000F => Kind::DeviceLost,
        // AUDCLNT_E_DEVICE_IN_USE
        0x8889_000A => Kind::InUse,
        // Media Foundation (MF_E_*): the encoder or the decoder
        h if h & 0xFFFF_0000 == 0xC00D_0000 => Kind::Encoder,
        _ => return None,
    })
}

/// The kind of an io error.
pub fn kind_of_io(e: &io::Error) -> Kind {
    if let Some(k) = e.raw_os_error().and_then(kind_of_code) {
        return k;
    }
    match e.kind() {
        io::ErrorKind::NotFound => Kind::Missing,
        io::ErrorKind::PermissionDenied => Kind::AccessDenied,
        io::ErrorKind::StorageFull => Kind::DiskFull,
        io::ErrorKind::ReadOnlyFilesystem => Kind::ReadOnly,
        io::ErrorKind::TimedOut => Kind::TimedOut,
        io::ErrorKind::NotConnected | io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => Kind::ShareOffline,
        _ => Kind::Other,
    }
}

/// The sentence, then the kind and the raw text on their own line.
pub fn tagged(message: &str, kind: Kind, details: &str) -> String {
    let details = details.trim();
    if details.is_empty() || details == message {
        format!("{message}\n[{}]", kind.tag())
    } else {
        format!("{message}\n[{}] {details}", kind.tag())
    }
}

/// The message without its tag line (Windows notifications, the tray).
pub fn plain(s: &str) -> &str {
    match s.find("\n[") {
        Some(i) if s[i + 2..].split(']').next().is_some_and(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')) => s[..i].trim_end(),
        _ => s,
    }
}

/// The drive of a path ("E:"), or the share ("\\nas\clips") for a network path.
pub fn place_of(path: &Path) -> Option<String> {
    let s = path.to_string_lossy().replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\") {
        let mut parts = rest.split('\\').filter(|p| !p.is_empty());
        let (server, share) = (parts.next()?, parts.next());
        return Some(match share {
            Some(sh) => format!("\\\\{server}\\{sh}"),
            None => format!("\\\\{server}"),
        });
    }
    let b = s.as_bytes();
    (b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic()).then(|| s[..2].to_ascii_uppercase())
}

/// True when the drive or share of `path` is not there at all.
fn place_gone(path: &Path) -> bool {
    match place_of(path) {
        Some(p) if p.starts_with("\\\\") => exists_soon(Path::new(&p)) != Some(true),
        Some(p) => exists_soon(Path::new(&format!("{p}\\"))) != Some(true),
        None => false,
    }
}

/// Whether `path` exists, asked on a helper thread: an offline share or a
/// sleeping network drive can take tens of seconds to say no, and this runs
/// on an error path that must not hang. None = no answer within 300 ms (the
/// probe finishes on its own and is dropped).
pub fn exists_soon(path: &Path) -> Option<bool> {
    let (tx, rx) = std::sync::mpsc::channel();
    let p = path.to_path_buf();
    std::thread::Builder::new()
        .name("exists-probe".into())
        .spawn(move || {
            let _ = tx.send(p.exists());
        })
        .ok()?;
    rx.recv_timeout(std::time::Duration::from_millis(300)).ok()
}

/// A copy from `src` to `dest` failed: say it about the side that failed. A
/// full or read-only drive is the destination's; a missing file is the
/// source when the source is gone, else the destination's folder or drive.
pub fn explain_copy(e: &io::Error, src: &Path, dest: &Path) -> String {
    let at = match kind_of_io(e) {
        Kind::Missing if exists_soon(src) == Some(false) => src,
        // The source is there, so the destination folder (or its drive) is not.
        Kind::Missing => dest.parent().unwrap_or(dest),
        Kind::DiskFull | Kind::ReadOnly => dest,
        // In use, access denied: either side; the sentence names neither.
        _ => return tagged(kind_of_io(e).sentence(), kind_of_io(e), &e.to_string()),
    };
    explain_io(e, Some(at))
}

/// A failed SHFileOperation (copy, move, Recycle Bin). Its DE_* codes are its
/// own and overlap Win32 codes (0x79 is "path too deep", not a time-out), so
/// they are read first; other values are Win32 codes. `fallback` is the
/// sentence for anything unknown.
pub fn explain_shell_op(code: i32, fallback: &str, details: &str) -> String {
    let (kind, text): (Kind, &str) = match code {
        // DE_OPCANCELLED
        0x75 => (Kind::Cancelled, "Cancelled."),
        // DE_ACCESSDENIEDSRC
        0x78 => (Kind::AccessDenied, Kind::AccessDenied.sentence()),
        // DE_INVALIDFILES, "a path does not exist"
        0x7C | 0x402 => (Kind::Missing, "A file is not there any more (moved, renamed or deleted)."),
        // DE_SAMEFILE
        0x71 => (Kind::Other, "The source and the destination are the same file."),
        // DE_ROOTDIR
        0x74 | 0x10074 => (Kind::Other, "A whole drive cannot be moved or copied. Open it and select what is in it."),
        // DE_DESTSUBTREE, DE_DESTSAMETREE
        0x76 | 0x7D => (Kind::Other, "A folder cannot go inside itself. Pick another destination."),
        // DE_PATHTOODEEP, DE_FILENAMETOOLONG
        0x79 | 0x81 => (Kind::Other, "The path or the name is too long for Windows. Use a shorter name, or a folder nearer the drive's root."),
        // DE_FLDDESTISFILE, DE_FILEDESTISFLD
        0x7E | 0x80 => (Kind::Other, "A file and a folder there have the same name. Rename one, then try again."),
        // DE_DEST_IS_CDROM, _DVD, _CDRECORD
        0x82..=0x84 => (Kind::ReadOnly, "The destination is a CD or DVD, which cannot be written to here. Pick another drive."),
        // DE_FILE_TOO_LARGE
        0x85 => (Kind::Other, "The file is too big for the destination drive (a FAT32 drive holds files up to 4 GB). Pick another drive."),
        // DE_MANYSRC1DEST, DE_DIFFDIR, DE_MANYDEST, DE_SRC_IS_*, DE_ERROR_MAX, DE_ERROR_ON_DEST
        0x72 | 0x73 | 0x7A | 0x86..=0x88 | 0xB7 | 0x10000 => (Kind::Other, fallback),
        c => match kind_of_code(c) {
            Some(k) => (k, k.sentence()),
            None => (Kind::Other, fallback),
        },
    };
    tagged(text, kind, details)
}

/// Rewords a message that may carry a tag line, keeping the tag at the end
/// ("Replay is not running: <why> Lastshot keeps trying.\n[kind] details"),
/// so `plain` and the app's mapper still find it.
pub fn reword(s: &str, f: impl FnOnce(&str) -> String) -> String {
    let p = plain(s);
    if p.len() == s.len() {
        f(s)
    } else {
        format!("{}{}", f(p), &s[p.len()..])
    }
}

/// An io error on `path` in plain words, tagged. A missing path whose drive is
/// gone says the drive is not connected (a USB drive unplugged, a share
/// offline), and names it.
pub fn explain_io(e: &io::Error, path: Option<&Path>) -> String {
    let mut kind = kind_of_io(e);
    if kind == Kind::Missing && path.is_some_and(place_gone) {
        kind = if path.and_then(place_of).is_some_and(|p| p.starts_with("\\\\")) { Kind::ShareOffline } else { Kind::DriveGone };
    }
    tagged(&sentence_at(kind, path), kind, &e.to_string())
}

/// The sentence for `kind`, naming the drive, share or file when that helps.
pub fn sentence_at(kind: Kind, path: Option<&Path>) -> String {
    let place = path.and_then(place_of);
    let name = path.and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string());
    match (kind, place, name) {
        (Kind::DriveGone, Some(d), _) if !d.starts_with("\\\\") => format!("Drive {d} is not connected. Plug it back in, then try again."),
        (Kind::ShareOffline, Some(s), _) if s.starts_with("\\\\") => format!("The network folder {s} is not reachable. Check that the other PC or NAS is on and connected, then try again."),
        (Kind::DiskFull, Some(d), _) if !d.starts_with("\\\\") => format!("Drive {d} is full. Free up space, or save to another drive."),
        (Kind::Missing, _, Some(n)) => format!("“{n}” is not there (moved, renamed or deleted)."),
        (k, _, _) => k.sentence().to_string(),
    }
}

/// A Windows API error (HRESULT) in plain words, tagged. Unknown codes keep a
/// short neutral sentence; the code is in the details either way.
pub fn explain_hresult(hr: u32, message: &str, doing: &str) -> String {
    let kind = kind_of_hresult(hr).unwrap_or(Kind::Other);
    let text = if kind == Kind::Other { format!("Windows could not {doing}.") } else { kind.sentence().to_string() };
    tagged(&text, kind, &format!("{} (0x{hr:08X})", message.trim()))
}

/// Which Windows Settings page an error's action opens. Only these, so a page
/// cannot ask for any URL.
fn windows_page(page: &str) -> Option<&'static str> {
    Some(match page {
        "storage" => "ms-settings:storagesense",
        "camera" => "ms-settings:privacy-webcam",
        "microphone" => "ms-settings:privacy-microphone",
        "display" => "ms-settings:display",
        "sound" => "ms-settings:sound",
        _ => return None,
    })
}

/// Opens one of Windows' own Settings pages (Free up space, the camera or
/// microphone privacy switch). Lastshot never changes the Windows setting.
#[tauri::command]
pub fn open_windows_page(app: tauri::AppHandle, page: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let url = windows_page(&page).ok_or_else(|| format!("Unknown Windows page: {page}"))?;
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_map_to_kinds() {
        assert_eq!(kind_of_code(112), Some(Kind::DiskFull));
        assert_eq!(kind_of_code(32), Some(Kind::InUse));
        assert_eq!(kind_of_code(5), Some(Kind::AccessDenied));
        assert_eq!(kind_of_code(19), Some(Kind::ReadOnly));
        assert_eq!(kind_of_code(53), Some(Kind::ShareOffline));
        assert_eq!(kind_of_code(21), Some(Kind::DriveGone));
        assert_eq!(kind_of_code(1223), Some(Kind::Cancelled));
        assert_eq!(kind_of_code(99999), None);
        assert_eq!(kind_of_hresult(0x8007_0070), Some(Kind::DiskFull));
        assert_eq!(kind_of_hresult(0x887A_0005), Some(Kind::Gpu));
        assert_eq!(kind_of_hresult(0xC00D_36B4), Some(Kind::Encoder));
        assert_eq!(kind_of_hresult(0x8889_0004), Some(Kind::DeviceLost));
        assert_eq!(kind_of_io(&io::Error::from_raw_os_error(112)), Kind::DiskFull);
        assert_eq!(kind_of_io(&io::Error::new(io::ErrorKind::NotFound, "x")), Kind::Missing);
    }

    #[test]
    fn the_tag_rides_on_its_own_line_and_comes_off() {
        let t = tagged("The drive is full.", Kind::DiskFull, "os error 112");
        assert_eq!(t, "The drive is full.\n[disk-full] os error 112");
        assert_eq!(plain(&t), "The drive is full.");
        assert_eq!(plain("No tag here"), "No tag here");
        // A message that only looks like it has a second line keeps it.
        assert_eq!(plain("one\n[Not A Tag] two"), "one\n[Not A Tag] two");
        assert_eq!(tagged("Cancelled.", Kind::Cancelled, ""), "Cancelled.\n[cancelled]");
    }

    #[test]
    fn places_and_names_are_said() {
        assert_eq!(place_of(Path::new("e:\\Clips\\a.mp4")).as_deref(), Some("E:"));
        assert_eq!(place_of(Path::new("\\\\nas\\clips\\a.mp4")).as_deref(), Some("\\\\nas\\clips"));
        assert_eq!(place_of(Path::new("clips")), None);
        assert_eq!(sentence_at(Kind::DriveGone, Some(Path::new("Q:\\x"))), "Drive Q: is not connected. Plug it back in, then try again.");
        assert_eq!(sentence_at(Kind::Missing, Some(Path::new("C:\\a\\Ace.mp4"))), "“Ace.mp4” is not there (moved, renamed or deleted).");
        assert_eq!(sentence_at(Kind::DiskFull, Some(Path::new("D:\\x"))), "Drive D: is full. Free up space, or save to another drive.");
    }

    #[test]
    fn a_missing_drive_reads_as_not_connected() {
        #[cfg(windows)]
        {
            // A drive letter that is almost never there.
            let p = Path::new("Q:\\Lastshot-test\\none");
            if !Path::new("Q:\\").exists() {
                let e = std::fs::read_dir(p).unwrap_err();
                let s = explain_io(&e, Some(p));
                assert!(s.starts_with("Drive Q: is not connected."), "{s}");
                assert!(s.contains("\n[drive-gone] "), "{s}");
            }
        }
        let e = io::Error::from_raw_os_error(112);
        let s = explain_io(&e, None);
        assert!(s.starts_with(Kind::DiskFull.sentence()));
        assert!(s.contains("[disk-full]"));
    }

    #[test]
    fn hresults_keep_their_code_as_details() {
        let s = explain_hresult(0x887A_0005, "The GPU device instance has been suspended.", "capture the screen");
        assert!(s.starts_with(Kind::Gpu.sentence()));
        assert!(s.ends_with("(0x887A0005)"));
        let s = explain_hresult(0x8000_4005, "Unspecified error", "capture the screen");
        assert!(s.starts_with("Windows could not capture the screen."), "{s}");
    }

    #[test]
    fn windows_pages_are_a_closed_list() {
        assert_eq!(windows_page("storage"), Some("ms-settings:storagesense"));
        assert_eq!(windows_page("https://example.com"), None);
    }

    #[test]
    fn a_copy_error_names_the_side_that_failed() {
        let d = std::env::temp_dir().join(format!("lastshot-errors-copy-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let src = d.join("Ace.mp4");
        std::fs::write(&src, b"x").unwrap();
        let dest = Path::new("E:\\Clips\\Ace.mp4");
        // A full drive is the destination's, never the source's.
        let full = explain_copy(&io::Error::from_raw_os_error(112), &src, dest);
        assert!(full.starts_with("Drive E: is full"), "{full}");
        // The source is there: a missing path is the destination's folder (or its drive).
        let gone = explain_copy(&io::Error::from_raw_os_error(3), &src, dest);
        assert!(gone.starts_with("Drive E: is not connected") || gone.starts_with("“Clips” is not there"), "{gone}");
        // The source is gone: it is the one that is not there.
        let _ = std::fs::remove_file(&src);
        let missing = explain_copy(&io::Error::from_raw_os_error(2), &src, dest);
        assert!(missing.starts_with("“Ace.mp4” is not there"), "{missing}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn shell_op_codes_are_their_own() {
        assert!(explain_shell_op(0x79, "x", "d").starts_with("The path or the name is too long"));
        assert!(explain_shell_op(0x7C, "x", "d").contains("\n[missing] d"));
        assert!(explain_shell_op(32, "x", "d").contains("\n[in-use] d"));
        assert!(explain_shell_op(0x4242, "Windows could not.", "d").starts_with("Windows could not."));
    }

    #[test]
    fn reword_keeps_the_tag_at_the_end() {
        let e = tagged("The drive is full.", Kind::DiskFull, "os error 112");
        let s = reword(&e, |w| format!("Replay is not running: {w} Lastshot keeps trying."));
        assert_eq!(plain(&s), "Replay is not running: The drive is full. Lastshot keeps trying.");
        assert!(s.ends_with("\n[disk-full] os error 112"), "{s}");
        assert_eq!(reword("plain", |w| format!("<{w}>")), "<plain>");
    }

    #[test]
    fn the_existence_probe_answers_quickly() {
        assert_eq!(exists_soon(&std::env::temp_dir()), Some(true));
        assert_eq!(exists_soon(Path::new("C:\\no\\such\\lastshot\\path")), Some(false));
    }
}
