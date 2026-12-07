//! Files' "This PC" search, live: walks your own folders first, then the chosen
//! drives, on background-priority threads, streaming hits; cancelled by the
//! next keystroke; 2+ characters or a filter; a result cap. Plus the lists of
//! what is never looked at and the drive list (internal drives by default).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use serde::Serialize;

use crate::explorer_fs::FsEntry;
use crate::fs_search::{walk, Opts, Query};
use crate::settings::PcIndexSettings;

fn settings(app: &tauri::AppHandle) -> PcIndexSettings {
    use tauri::Manager;
    app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().pc_index.clone()).unwrap_or_default()
}

/// `\\?\C:\x` → `C:\x`, `\\?\UNC\s\x` → `\\s\x`, no trailing slash.
pub fn clean(p: &str) -> String {
    let p = p.replace('/', "\\");
    let p = if let Some(r) = p.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{r}")
    } else if let Some(r) = p.strip_prefix("\\\\?\\") {
        r.to_string()
    } else {
        p
    };
    p.trim_end_matches('\\').to_string()
}

/// A reparse point that is a link (not looked into). Cloud folders (OneDrive,
/// Dropbox: recall/pinned attributes) are real folders and are looked into.
pub fn link_attrs(a: u32) -> bool {
    const REPARSE: u32 = 0x400;
    const CLOUD: u32 = 0x40000 | 0x400000 | 0x80000 | 0x100000;
    a & REPARSE != 0 && a & CLOUD == 0
}

/// Never listed.
pub fn skip_name(name: &str) -> bool {
    name.starts_with('$') || name.eq_ignore_ascii_case("System Volume Information") || name.eq_ignore_ascii_case("desktop.ini") || name.eq_ignore_ascii_case("thumbs.db")
}
/// Listed, but not looked into (huge, never what a person looks for).
pub fn skip_inside(name: &str) -> bool {
    name.eq_ignore_ascii_case("node_modules")
}
/// Whole folders left out at a drive's top.
pub fn skip_top(name: &str) -> bool {
    name.eq_ignore_ascii_case("Windows") || name.eq_ignore_ascii_case("Windows.old")
}

#[cfg(windows)]
pub fn background_thread() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}
#[cfg(not(windows))]
pub fn background_thread() {}

/// A game or another full-screen app is in front (the save card's test:
/// exclusive, borderless, a window over its screen, or Windows' busy mode;
/// a normal maximised window does not count).
pub fn in_front() -> bool {
    crate::frames::front().is_some_and(|f| f.kind.is_some())
}


// ---------------------------------------------------------------- drives

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveChoice {
    /// `C:\`
    pub root: String,
    pub label: String,
    /// "SATA", "NVMe", "USB", "SD card", "virtual"…
    pub bus: String,
    /// A fixed internal drive (the default choice; watched for changes).
    pub internal: bool,
    pub chosen: bool,
    pub used_bytes: u64,
}

/// Bus of a drive (IOCTL_STORAGE_QUERY_PROPERTY; no admin needed): (bus type, removable media). None: it cannot be asked (a virtual drive).
#[cfg(windows)]
fn drive_bus(root: &str) -> Option<(u32, bool)> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING};
    use windows::Win32::System::IO::DeviceIoControl;
    const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;
    let dev = format!("\\\\.\\{}", root.trim_end_matches('\\'));
    unsafe {
        let h = CreateFileW(&HSTRING::from(dev.as_str()), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, FILE_FLAGS_AND_ATTRIBUTES(0), HANDLE::default()).ok()?;
        // STORAGE_PROPERTY_QUERY { PropertyId: StorageDeviceProperty (0), QueryType: PropertyStandardQuery (0), AdditionalParameters }
        let query = [0u32; 3];
        let mut out = [0u32; 256];
        let mut got = 0u32;
        let ok = DeviceIoControl(
            h,
            IOCTL_STORAGE_QUERY_PROPERTY,
            Some(query.as_ptr() as *const _),
            12,
            Some(out.as_mut_ptr() as *mut _),
            (out.len() * 4) as u32,
            Some(&mut got),
            None,
        )
        .is_ok();
        let _ = CloseHandle(h);
        if !ok || got < 32 {
            return None;
        }
        // STORAGE_DEVICE_DESCRIPTOR: RemovableMedia at byte 10, BusType at byte 28.
        let bytes = std::slice::from_raw_parts(out.as_ptr() as *const u8, 32);
        Some((out[7], bytes[10] != 0))
    }
}
#[cfg(not(windows))]
fn drive_bus(_root: &str) -> Option<(u32, bool)> {
    None
}

fn bus_name(b: Option<u32>) -> &'static str {
    match b {
        Some(1) => "SCSI",
        Some(2) | Some(3) => "ATA",
        Some(4) => "FireWire",
        Some(7) => "USB",
        Some(8) => "RAID",
        Some(9) => "iSCSI",
        Some(10) => "SAS",
        Some(11) => "SATA",
        Some(12) => "SD card",
        Some(13) => "MMC",
        Some(14) | Some(15) => "virtual",
        Some(16) => "Storage Spaces",
        Some(17) => "NVMe",
        Some(18) | Some(19) => "internal",
        _ => "unknown",
    }
}
/// Internal buses (never USB, FireWire, SD, iSCSI or virtual, even when Windows calls the drive "fixed").
fn bus_internal(b: Option<u32>, removable: bool) -> bool {
    !removable && matches!(b, Some(1 | 2 | 3 | 8 | 10 | 11 | 16 | 17 | 18 | 19))
}

/// Every local drive with its bus and whether it is (or would be) indexed.
pub fn drive_choices(set: &PcIndexSettings) -> Vec<DriveChoice> {
    crate::explorer_fs::read_drives()
        .into_iter()
        .filter(|d| d.kind == "fixed" || d.kind == "removable")
        .map(|d| {
            let info = drive_bus(&d.root);
            let internal = d.kind == "fixed" && info.is_some_and(|(b, rm)| bus_internal(Some(b), rm));
            let chosen = if set.drives.is_empty() { internal } else { set.drives.iter().any(|x| same_root(x, &d.root)) };
            DriveChoice {
                bus: bus_name(info.map(|i| i.0)).into(),
                label: d.label,
                internal,
                chosen,
                used_bytes: d.total_bytes.saturating_sub(d.free_bytes),
                root: d.root,
            }
        })
        .collect()
}

pub fn same_root(a: &str, b: &str) -> bool {
    clean(a).eq_ignore_ascii_case(&clean(b))
}


// ---------------------------------------------------------------- live search

/// How many items the last complete live search looked at (the opt-in index reads it for its size estimate).
pub static SEEN_ITEMS: AtomicU64 = AtomicU64::new(0);

pub struct LivePhase {
    pub roots: Vec<PathBuf>,
    pub skip: Vec<String>,
}

/// Your own folders first (where nearly everything you look for is), then the chosen drives without them.
pub fn live_phases(app: &tauri::AppHandle) -> Vec<LivePhase> {
    let set = settings(app);
    let drives: Vec<PathBuf> = drive_choices(&set).into_iter().filter(|d| d.chosen).map(|d| PathBuf::from(d.root)).collect();
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from).filter(|h| h.is_dir());
    let mut out = Vec::new();
    if let Some(h) = &home {
        out.push(LivePhase { roots: vec![h.clone()], skip: Vec::new() });
    }
    out.push(LivePhase { roots: drives, skip: home.iter().map(|h| crate::fs_search::norm(h)).collect() });
    out
}

/// The live This PC search: phases in order, one result cap for all, one
/// `done` at the very end; `cancel` stops it within a folder.
pub fn live_search(phases: &[LivePhase], q: &Query, limit: usize, cancel: &AtomicBool, stats: &std::sync::Arc<crate::fs_search::Stats>, emit: &(dyn Fn(Vec<FsEntry>, u64, bool) + Sync)) {
    let found = AtomicUsize::new(0);
    let base = AtomicU64::new(0);
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 4);
    for ph in phases {
        let left = limit.saturating_sub(found.load(Ordering::Relaxed));
        if left == 0 || cancel.load(Ordering::Relaxed) {
            break;
        }
        let b0 = base.load(Ordering::Relaxed);
        let opts = Opts { limit: left, hidden: false, threads, pc: true, skip: ph.skip.clone(), stats: stats.clone() };
        walk(&ph.roots, q, &opts, cancel, &|items, scanned, done| {
            if done {
                base.store(b0 + scanned, Ordering::Relaxed);
                return;
            }
            found.fetch_add(items.len(), Ordering::Relaxed);
            emit(items, b0 + scanned, false);
        });
    }
    let all_seen = !cancel.load(Ordering::Relaxed) && found.load(Ordering::Relaxed) < limit;
    if all_seen {
        SEEN_ITEMS.store(base.load(Ordering::Relaxed), Ordering::Relaxed);
    }
    emit(Vec::new(), base.load(Ordering::Relaxed), true);
}

