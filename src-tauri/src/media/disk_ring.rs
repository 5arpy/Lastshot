//! The replay's disk part: long replays cost disk, not RAM.
//!
//! The replay ring keeps its newest part in memory. When a replay is longer
//! than memory should hold (`plan`), whole key-frame groups that leave the
//! memory part are moved here instead of being dropped, and aged out of here
//! by the replay's window. A Save reads them back one packet at a time while
//! it writes the clip (never the whole history in memory).
//!
//! On disk:
//! - **Segment files** of up to `SEG_BYTES`, append only, written by one
//!   writer thread in batches of about half a second (large sequential
//!   writes; nothing is ever rewritten), deleted whole when every packet in
//!   them has aged out. SSD friendly: each byte of the replay is written once.
//! - Opened **delete-on-close**: when Lastshot ends for any reason (a crash,
//!   Task Manager), Windows deletes them. A power cut can leave some: the
//!   next start removes the ones whose process is gone (`sweep`).
//! - **Space:** checked before (the plan needs the replay's size plus a
//!   reserve) and every few seconds while it runs; below the reserve the
//!   disk part takes nothing more (the oldest part is dropped as before, the
//!   replay gets shorter) and says so, never filling the drive.
//! - **A slow drive** (a busy HDD, USB) never stalls capture: the queue of
//!   packets waiting for the writer is capped; past the cap the oldest part
//!   is dropped and that is logged.
//!
//! Lock order: the ring's lock, then this tier's. The writer takes only this
//! tier's lock, and never holds it while it writes.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};

use super::recorder::{EncodedPacket, TrackKind};

/// Most bytes in one segment file.
pub const SEG_BYTES: u64 = 64 * 1024 * 1024;
/// The writer wakes at least this often.
const WRITE_EVERY: Duration = Duration::from_millis(500);
/// It wakes early when this much waits.
const WRITE_SOON_BYTES: usize = 6 * 1024 * 1024;
/// Most bytes waiting for the writer (a drive that can't keep up).
pub const PENDING_MAX: usize = 96 * 1024 * 1024;
/// Free space kept on the drive, whatever the replay wants.
pub const RESERVE_BYTES: u64 = 3 * 1024 * 1024 * 1024;
/// How often the writer checks the free space.
const SPACE_EVERY: Duration = Duration::from_secs(5);
/// File name ending of a segment.
const EXT: &str = "lsring";

/// A segment file. Deleted by Windows when the last handle goes (every
/// packet aged out, and no Save still reading it).
pub struct SegFile {
    file: std::fs::File,
    /// Packets in it that are still part of the replay.
    live: AtomicUsize,
    path: PathBuf,
}

impl SegFile {
    fn create(path: PathBuf) -> std::io::Result<SegFile> {
        let mut o = std::fs::OpenOptions::new();
        o.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ: u32 = 0x1;
            const FILE_SHARE_DELETE: u32 = 0x4;
            const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
            const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
            o.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).custom_flags(FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_SEQUENTIAL_SCAN);
        }
        let file = o.open(&path)?;
        Ok(SegFile { file, live: AtomicUsize::new(0), path })
    }

    fn write_at(&self, off: u64, buf: &[u8]) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileExt;
            let mut done = 0usize;
            while done < buf.len() {
                let n = self.file.seek_write(&buf[done..], off + done as u64)?;
                if n == 0 {
                    return Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "the drive took nothing"));
                }
                done += n;
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::FileExt;
            self.file.write_all_at(buf, off)
        }
    }

    fn read_at(&self, off: u64, buf: &mut [u8]) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileExt;
            let mut done = 0usize;
            while done < buf.len() {
                let n = self.file.seek_read(&mut buf[done..], off + done as u64)?;
                if n == 0 {
                    return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "a replay segment ended early"));
                }
                done += n;
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::FileExt;
            self.file.read_exact_at(buf, off)
        }
    }
}

impl Drop for SegFile {
    fn drop(&mut self) {
        // Delete-on-close does it on Windows; elsewhere (tests) by hand.
        #[cfg(not(windows))]
        let _ = std::fs::remove_file(&self.path);
        let _ = &self.path;
    }
}

/// A packet that lives on disk.
#[derive(Clone)]
pub struct DiskPacket {
    pub track: TrackKind,
    pub pts_hns: i64,
    pub duration_hns: i64,
    pub keyframe: bool,
    pub generation: u32,
    /// Sound only: the track (see `EncodedPacket::atrack`).
    pub atrack: u8,
    seg: Arc<SegFile>,
    off: u64,
    len: u32,
}

impl DiskPacket {
    pub fn len(&self) -> usize {
        self.len as usize
    }
    /// Reads the packet's bytes back.
    pub fn read(&self) -> std::io::Result<Vec<u8>> {
        let mut buf = vec![0u8; self.len as usize];
        self.seg.read_at(self.off, &mut buf)?;
        Ok(buf)
    }
}

/// What the replay holds, in memory or on disk: what a Save gets.
#[derive(Clone)]
pub enum Held {
    Mem(EncodedPacket),
    Disk(DiskPacket),
}

impl Held {
    pub fn pts_hns(&self) -> i64 {
        match self {
            Held::Mem(p) => p.pts_hns,
            Held::Disk(p) => p.pts_hns,
        }
    }
    pub fn duration_hns(&self) -> i64 {
        match self {
            Held::Mem(p) => p.duration_hns,
            Held::Disk(p) => p.duration_hns,
        }
    }
    pub fn keyframe(&self) -> bool {
        match self {
            Held::Mem(p) => p.keyframe,
            Held::Disk(p) => p.keyframe,
        }
    }
    pub fn generation(&self) -> u32 {
        match self {
            Held::Mem(p) => p.generation,
            Held::Disk(p) => p.generation,
        }
    }
    /// Sound only: the track (0 = the mix).
    pub fn atrack(&self) -> u8 {
        match self {
            Held::Mem(p) => p.atrack,
            Held::Disk(p) => p.atrack,
        }
    }
    pub fn len(&self) -> usize {
        match self {
            Held::Mem(p) => p.data.len(),
            Held::Disk(p) => p.len(),
        }
    }
    pub fn on_disk(&self) -> bool {
        matches!(self, Held::Disk(_))
    }
    /// The packet's bytes, read from disk when they are there.
    pub fn with_data<R>(&self, f: impl FnOnce(&[u8]) -> R) -> std::io::Result<R> {
        match self {
            Held::Mem(p) => Ok(f(&p.data)),
            Held::Disk(p) => p.read().map(|b| f(&b)),
        }
    }
}

struct Inner {
    dir: PathBuf,
    video: VecDeque<DiskPacket>,
    audio: VecDeque<DiskPacket>,
    /// Moved out of memory, not written yet (oldest first), with a number.
    pending: VecDeque<(u64, EncodedPacket)>,
    pending_bytes: usize,
    next_seq: u64,
    /// Segment files with live packets; the last is the one being written.
    segs: Vec<Arc<SegFile>>,
    /// Bytes written into the last segment.
    cur_len: u64,
    disk_bytes: u64,
    /// The drive is short of space: nothing more is taken.
    full: bool,
    /// Packets dropped because the writer could not keep up.
    dropped_slow: u64,
    last_error: Option<String>,
    /// A packet was refused (no room, a slow drive, a failed write): what is
    /// held would leave a hole in the replay, so it was let go, and nothing
    /// is taken again until a key frame starts a clean run.
    need_key: bool,
}

/// The disk part of one replay ring.
pub struct DiskTier {
    inner: Arc<Mutex<Inner>>,
    wake: Arc<Condvar>,
    stop: Arc<AtomicBool>,
}

static SEG_NO: AtomicU32 = AtomicU32::new(0);

/// Where the disk part goes by default: Lastshot's local data folder (not
/// roaming, never synced).
pub fn default_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("Lastshot")
        .join("replay-disk")
}

/// Bytes a replay of `seconds` at `kbps` is expected to take (with head
/// room for the encoder's peaks and the sound).
pub fn expected_bytes(seconds: u32, kbps: u32, audio_kbps: u32) -> u64 {
    (seconds as u64 * (kbps as u64 + audio_kbps as u64) * 1000 / 8) * 13 / 10
}

/// How a replay keeps its history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// Use the disk part.
    pub disk: bool,
    /// Bytes the memory part may hold.
    pub ram_bytes: u64,
    /// Why (for the log and Settings).
    pub why: String,
}

/// The memory part's length when the disk holds the rest.
pub const HEAD_SECONDS: u32 = 20;

/// Decides where a replay keeps its history. `store` is the setting
/// ("auto", "memory", "disk"); `ram_ceiling` what memory may hold for the
/// replay; `free_disk` the free space where the disk part would go.
pub fn plan(store: &str, seconds: u32, kbps: u32, audio_kbps: u32, ram_ceiling: u64, free_disk: Option<u64>) -> Plan {
    let need = expected_bytes(seconds, kbps, audio_kbps);
    let head = expected_bytes(HEAD_SECONDS.min(seconds), kbps, audio_kbps).max(24 << 20);
    // "Auto" keeps the usual lengths in memory (no disk writes at all) and
    // moves to disk once a replay would take more than this.
    let auto_limit = ram_ceiling.min(768 << 20);
    let want_disk = match store {
        "memory" => false,
        "disk" => seconds > HEAD_SECONDS,
        _ => need > auto_limit,
    };
    if !want_disk {
        return Plan { disk: false, ram_bytes: need.min(ram_ceiling), why: if store == "memory" { "memory only (setting)".into() } else { "fits in memory".into() } };
    }
    match free_disk {
        Some(free) if free >= need.saturating_sub(head) + RESERVE_BYTES => {
            Plan { disk: true, ram_bytes: head.min(ram_ceiling), why: format!("{} on disk, the newest {HEAD_SECONDS} s in memory", gb(need.saturating_sub(head))) }
        }
        Some(free) => Plan {
            disk: false,
            ram_bytes: need.min(ram_ceiling),
            why: format!("the drive has {} free and the replay needs {} plus {} kept free: memory only", gb(free), gb(need.saturating_sub(head)), gb(RESERVE_BYTES)),
        },
        None => Plan { disk: false, ram_bytes: need.min(ram_ceiling), why: "the replay folder cannot be used: memory only".into() },
    }
}

fn gb(b: u64) -> String {
    if b >= 1 << 30 {
        format!("{:.1} GB", b as f64 / (1u64 << 30) as f64)
    } else {
        format!("{} MB", b >> 20)
    }
}

/// Removes segment files left by a Lastshot that is gone (a power cut);
/// files of a running copy (a test copy beside the real one) are left.
pub fn sweep(dir: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    let me = std::process::id();
    let mut n = 0;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(pid) = owner_of(&name) else { continue };
        if pid == me || process_alive(pid) {
            continue;
        }
        if std::fs::remove_file(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

/// The pid in a segment's file name (`ring-<pid>-<n>.lsring`).
pub fn owner_of(name: &str) -> Option<u32> {
    let rest = name.strip_prefix("ring-")?.strip_suffix(&format!(".{EXT}"))?;
    rest.split('-').next()?.parse().ok()
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code).is_ok();
        let _ = CloseHandle(h);
        ok && code == STILL_ACTIVE.0 as u32
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        true
    }
}

impl DiskTier {
    /// Starts a disk part in `dir` (made if missing; old files of dead runs
    /// removed). Err when the folder can't be used.
    pub fn open(dir: PathBuf) -> std::io::Result<DiskTier> {
        std::fs::create_dir_all(&dir)?;
        let swept = sweep(&dir);
        if swept > 0 {
            log::info!("[lastshot] replay disk: removed {swept} file(s) left by an earlier run that ended unexpectedly");
        }
        // Proves the folder takes a file before the replay relies on it.
        let probe = new_segment(&dir)?;
        let inner = Arc::new(Mutex::new(Inner {
            dir,
            video: VecDeque::new(),
            audio: VecDeque::new(),
            pending: VecDeque::new(),
            pending_bytes: 0,
            next_seq: 0,
            segs: vec![Arc::new(probe)],
            cur_len: 0,
            disk_bytes: 0,
            full: false,
            dropped_slow: 0,
            last_error: None,
            need_key: false,
        }));
        let wake = Arc::new(Condvar::new());
        let stop = Arc::new(AtomicBool::new(false));
        let (i2, w2, s2) = (Arc::clone(&inner), Arc::clone(&wake), Arc::clone(&stop));
        std::thread::Builder::new()
            .name("lastshot-replay-disk".into())
            .spawn(move || writer(i2, w2, s2))?;
        Ok(DiskTier { inner, wake, stop })
    }

    /// Takes a packet that leaves the memory part. False when the disk part
    /// can't take it now (short of space, or the writer is behind): the
    /// caller drops it.
    pub fn spill(&self, pkt: EncodedPacket) -> bool {
        let mut g = self.inner.lock();
        let slow = g.pending_bytes + pkt.data.len() > PENDING_MAX;
        if g.full || slow {
            if slow && !g.full {
                g.dropped_slow += 1;
                if g.dropped_slow == 1 || g.dropped_slow % 1000 == 0 {
                    log::warn!("[lastshot] replay disk: the drive is not keeping up ({} MB waiting); the older part is let go instead", g.pending_bytes >> 20);
                }
            }
            // The caller drops this packet, so what is held would end in a
            // hole (a cut group, a jump in time): it goes, and the disk part
            // starts again at the next key frame.
            reset_history(&mut g);
            return false;
        }
        if g.need_key {
            if pkt.track == TrackKind::Video && pkt.keyframe {
                g.need_key = false;
            } else {
                return false;
            }
        }
        let seq = g.next_seq;
        g.next_seq += 1;
        g.pending_bytes += pkt.data.len();
        g.pending.push_back((seq, pkt));
        let soon = g.pending_bytes >= WRITE_SOON_BYTES;
        drop(g);
        if soon {
            self.wake.notify_one();
        }
        true
    }

    /// Lets go of what is older than `cutoff` (whole key-frame groups of
    /// video; sound older than the first video kept, less `lead`). Returns
    /// the bytes let go.
    pub fn age_out(&self, cutoff: i64, ram_video_front: Option<i64>, lead: i64) -> u64 {
        let mut g = self.inner.lock();
        let mut freed = 0u64;
        // Video: a group goes only when the next key frame is on disk too,
        // so the disk part always starts on a key frame.
        loop {
            let Some(front) = g.video.front() else { break };
            if front.pts_hns >= cutoff {
                break;
            }
            let next_key = g.video.iter().skip(1).position(|p| p.keyframe);
            let Some(n) = next_key else {
                // The rest of this group is waiting for the writer, or in
                // memory: once the memory part's front is past the cutoff
                // too, the whole disk video goes.
                let next = g.pending.iter().find(|(_, p)| p.track == TrackKind::Video && p.keyframe).map(|(_, p)| p.pts_hns).or(ram_video_front);
                if next.is_some_and(|f| f <= cutoff) {
                    while g.video.pop_front().map(|p| freed += forget(&p)).is_some() {}
                }
                break;
            };
            // The group that holds the cutoff stays: a replay holds at least
            // the asked length, never a group less.
            if g.video[n + 1].pts_hns > cutoff {
                break;
            }
            for _ in 0..=n {
                if let Some(p) = g.video.pop_front() {
                    freed += forget(&p);
                }
            }
        }
        let first_video = g.video.front().map(|p| p.pts_hns).or_else(|| g.pending.iter().find(|(_, p)| p.track == TrackKind::Video).map(|(_, p)| p.pts_hns)).or(ram_video_front);
        let audio_cut = first_video.map_or(cutoff, |f| f - lead);
        while g.audio.front().is_some_and(|p| p.pts_hns < audio_cut) {
            if let Some(p) = g.audio.pop_front() {
                freed += forget(&p);
            }
        }
        // Waiting packets past the window (a tiny window, a stalled writer).
        while g.pending.front().is_some_and(|(_, p)| p.pts_hns < cutoff && (p.track == TrackKind::Audio || g.video.is_empty())) {
            if let Some((_, p)) = g.pending.pop_front() {
                g.pending_bytes -= p.data.len().min(g.pending_bytes);
            }
        }
        g.disk_bytes = g.disk_bytes.saturating_sub(freed);
        retire(&mut g);
        freed
    }

    /// Everything goes (privacy pause, the replay turned off).
    pub fn clear(&self) {
        let mut g = self.inner.lock();
        g.video.clear();
        g.audio.clear();
        g.pending.clear();
        g.pending_bytes = 0;
        g.disk_bytes = 0;
        for s in &g.segs {
            s.live.store(0, Ordering::Relaxed);
        }
        retire(&mut g);
        // The replay starts again: its first video packet is a key frame.
        g.need_key = false;
    }

    /// Video and sound on disk (or waiting for it), oldest first, as a Save
    /// sees them.
    pub fn held(&self) -> (Vec<Held>, Vec<Held>) {
        let g = self.inner.lock();
        let mut v: Vec<Held> = g.video.iter().cloned().map(Held::Disk).collect();
        let mut a: Vec<Held> = g.audio.iter().cloned().map(Held::Disk).collect();
        for (_, p) in &g.pending {
            match p.track {
                TrackKind::Video => v.push(Held::Mem(p.clone())),
                TrackKind::Audio => a.push(Held::Mem(p.clone())),
            }
        }
        (v, a)
    }

    /// Oldest and newest video timestamp and how many video packets.
    pub fn video_span(&self) -> Option<(i64, i64, usize)> {
        let g = self.inner.lock();
        let first = g.video.front().map(|p| p.pts_hns).or_else(|| g.pending.iter().find(|(_, p)| p.track == TrackKind::Video).map(|(_, p)| p.pts_hns))?;
        let last = g.pending.iter().rev().find(|(_, p)| p.track == TrackKind::Video).map(|(_, p)| p.pts_hns).or_else(|| g.video.back().map(|p| p.pts_hns))?;
        let n = g.video.len() + g.pending.iter().filter(|(_, p)| p.track == TrackKind::Video).count();
        Some((first, last, n))
    }

    /// Bytes on disk, bytes waiting, short of space.
    pub fn usage(&self) -> (u64, usize, bool) {
        let g = self.inner.lock();
        (g.disk_bytes, g.pending_bytes, g.full)
    }

    pub fn dir(&self) -> PathBuf {
        self.inner.lock().dir.clone()
    }

    /// Waits until everything taken so far is written (tests).
    #[cfg(test)]
    pub fn flush_for_test(&self) {
        for _ in 0..400 {
            if self.inner.lock().pending.is_empty() {
                return;
            }
            self.wake.notify_one();
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("the writer did not catch up");
    }

    #[cfg(test)]
    fn set_full_for_test(&self, full: bool) {
        self.inner.lock().full = full;
    }

    #[cfg(test)]
    fn segments_for_test(&self) -> usize {
        self.inner.lock().segs.len()
    }
}

impl Drop for DiskTier {
    fn drop(&mut self) {
        // The writer ends by itself; files go with the last handle.
        self.stop.store(true, Ordering::Release);
        self.wake.notify_all();
    }
}

fn forget(p: &DiskPacket) -> u64 {
    p.seg.live.fetch_sub(1, Ordering::Relaxed);
    p.len as u64
}

/// Drops segment files with nothing live in them (never the one written).
fn retire(g: &mut Inner) {
    let n = g.segs.len();
    if n <= 1 {
        return;
    }
    let mut i = 0;
    g.segs.retain(|s| {
        i += 1;
        i == n || s.live.load(Ordering::Relaxed) > 0
    });
}

fn new_segment(dir: &Path) -> std::io::Result<SegFile> {
    // A file of a dead run that had this very process number (never swept: it
    // looks like ours) must not stop the replay: the next number is tried.
    loop {
        let n = SEG_NO.fetch_add(1, Ordering::Relaxed);
        match SegFile::create(dir.join(format!("ring-{}-{n}.{EXT}", std::process::id()))) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1_000_000 => continue,
            r => return r,
        }
    }
}

fn writer(inner: Arc<Mutex<Inner>>, wake: Arc<Condvar>, stop: Arc<AtomicBool>) {
    let mut space_at = Instant::now() - SPACE_EVERY;
    loop {
        let (batch, seg, off, dir) = {
            let mut g = inner.lock();
            if g.pending_bytes < WRITE_SOON_BYTES && !stop.load(Ordering::Acquire) {
                wake.wait_for(&mut g, WRITE_EVERY);
            }
            if stop.load(Ordering::Acquire) {
                return;
            }
            let mut batch: Vec<(u64, EncodedPacket)> = Vec::new();
            let mut bytes = 0usize;
            for (seq, p) in g.pending.iter() {
                if bytes > 0 && bytes + p.data.len() > 16 * 1024 * 1024 {
                    break;
                }
                bytes += p.data.len();
                batch.push((*seq, p.clone()));
            }
            let seg = g.segs.last().cloned();
            (batch, seg, g.cur_len, g.dir.clone())
        };
        // Free space, every few seconds, outside the lock.
        if space_at.elapsed() >= SPACE_EVERY {
            space_at = Instant::now();
            if let Some(free) = super::recorder::free_space(&dir) {
                let mut g = inner.lock();
                if !g.full && free < RESERVE_BYTES {
                    g.full = true;
                    log::warn!("[lastshot] replay disk: the drive has only {} free; the replay keeps no more on disk until there is room (it gets shorter, the drive never fills)", gb(free));
                } else if g.full && free > RESERVE_BYTES + (1 << 30) {
                    g.full = false;
                    log::info!("[lastshot] replay disk: room again ({} free); the replay grows back to its length", gb(free));
                }
            }
        }
        if batch.is_empty() {
            continue;
        }
        // A new segment when the current one is full (made outside the lock).
        let (seg, off) = match seg {
            Some(s) if off < SEG_BYTES => (s, off),
            _ => match new_segment(&dir) {
                Ok(s) => {
                    let s = Arc::new(s);
                    let mut g = inner.lock();
                    g.segs.push(Arc::clone(&s));
                    g.cur_len = 0;
                    retire(&mut g);
                    (s, 0)
                }
                Err(e) => {
                    fail(&inner, format!("a new replay file could not be made in {}: {e}", dir.display()));
                    continue;
                }
            },
        };
        let mut buf: Vec<u8> = Vec::with_capacity(batch.iter().map(|(_, p)| p.data.len()).sum());
        let mut at = Vec::with_capacity(batch.len());
        for (seq, p) in &batch {
            at.push((*seq, off + buf.len() as u64, p.data.len() as u32));
            buf.extend_from_slice(&p.data);
        }
        if let Err(e) = seg.write_at(off, &buf) {
            fail(&inner, format!("writing the replay to {} failed: {e}", dir.display()));
            continue;
        }
        let mut g = inner.lock();
        g.cur_len = g.cur_len.max(off + buf.len() as u64);
        for ((seq, p), (_, o, len)) in batch.into_iter().zip(at) {
            // Aged out or cleared while it was written: nothing to keep.
            if g.pending.front().map(|(s, _)| *s) != Some(seq) {
                continue;
            }
            g.pending.pop_front();
            g.pending_bytes -= p.data.len().min(g.pending_bytes);
            seg.live.fetch_add(1, Ordering::Relaxed);
            g.disk_bytes += len as u64;
            let d = DiskPacket { track: p.track, pts_hns: p.pts_hns, duration_hns: p.duration_hns, keyframe: p.keyframe, generation: p.generation, atrack: p.atrack, seg: Arc::clone(&seg), off: o, len };
            match p.track {
                TrackKind::Video => g.video.push_back(d),
                TrackKind::Audio => g.audio.push_back(d),
            }
        }
    }
}

/// A write failed: the disk part stops taking packets (the replay goes on in
/// memory, shorter), said once.
fn fail(inner: &Arc<Mutex<Inner>>, why: String) {
    let mut g = inner.lock();
    if !g.full {
        log::warn!("[lastshot] replay disk: {why}; the replay keeps only what memory holds");
    }
    g.full = true;
    g.last_error = Some(why);
    // Waiting packets would never be written, and what is held would end in a
    // hole: let it all go.
    reset_history(&mut g);
}

/// Lets go of everything held (a refused packet would leave a hole in it);
/// nothing is taken until the next key frame.
fn reset_history(g: &mut Inner) {
    g.video.clear();
    g.audio.clear();
    g.pending.clear();
    g.pending_bytes = 0;
    g.disk_bytes = 0;
    for s in &g.segs {
        s.live.store(0, Ordering::Relaxed);
    }
    retire(g);
    g.need_key = true;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pkt(track: TrackKind, pts_s: f64, key: bool, len: usize, fill: u8) -> EncodedPacket {
        EncodedPacket {
            track,
            data: vec![fill; len].into(),
            pts_hns: (pts_s * 10_000_000.0) as i64,
            duration_hns: 166_666,
            keyframe: key,
            generation: 1, atrack: 0,
        }
    }

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("lastshot-diskring-{name}-{}", std::process::id()))
    }

    #[test]
    fn the_plan_keeps_usual_lengths_in_memory_and_long_ones_on_disk() {
        let gb = 1u64 << 30;
        let ceiling = 6 * gb;
        // 60 s at 12 Mbit/s: memory, no disk writes.
        assert!(!plan("auto", 60, 12_000, 192, ceiling, Some(100 * gb)).disk);
        // 20 min: disk, with a small memory head.
        let p = plan("auto", 1200, 12_000, 192, ceiling, Some(100 * gb));
        assert!(p.disk, "{p:?}");
        assert!(p.ram_bytes < 80 << 20, "{p:?}");
        // The setting wins either way.
        assert!(!plan("memory", 1200, 12_000, 192, ceiling, Some(100 * gb)).disk);
        assert!(plan("disk", 120, 12_000, 192, ceiling, Some(100 * gb)).disk);
        // A drive without room for it plus the reserve: memory, and why.
        let short = plan("auto", 1200, 12_000, 192, ceiling, Some(2 * gb));
        assert!(!short.disk && short.why.contains("free"), "{short:?}");
        // No folder: memory.
        assert!(!plan("disk", 1200, 12_000, 192, ceiling, None).disk);
        // A weak PC with a small ceiling goes to disk sooner.
        assert!(plan("auto", 300, 12_000, 192, 256 << 20, Some(100 * gb)).disk);
    }

    #[test]
    fn segments_are_named_by_their_process() {
        assert_eq!(owner_of("ring-1234-7.lsring"), Some(1234));
        assert_eq!(owner_of("ring-x-7.lsring"), None);
        assert_eq!(owner_of("notes.txt"), None);
    }

    #[test]
    fn packets_go_to_disk_come_back_byte_for_byte_and_age_out_whole() {
        let dir = tmp("roundtrip");
        let t = DiskTier::open(dir.clone()).unwrap();
        // Three 1 s groups of video (a key frame and 5 deltas) and sound.
        for g in 0..3 {
            for i in 0..6 {
                t.spill(pkt(TrackKind::Video, g as f64 + i as f64 / 6.0, i == 0, 1000 + i, (g * 10 + i) as u8));
            }
            t.spill(pkt(TrackKind::Audio, g as f64 + 0.1, false, 300, 200 + g as u8));
        }
        t.flush_for_test();
        let (v, a) = t.held();
        assert_eq!(v.len(), 18);
        assert_eq!(a.len(), 3);
        assert!(v.iter().all(Held::on_disk));
        // Byte for byte.
        for (k, h) in v.iter().enumerate() {
            let (g, i) = (k / 6, k % 6);
            let data = h.with_data(|d| d.to_vec()).unwrap();
            assert_eq!(data.len(), 1000 + i);
            assert!(data.iter().all(|&b| b == (g * 10 + i) as u8));
        }
        let (bytes, waiting, full) = t.usage();
        assert!(bytes > 18_000 && waiting == 0 && !full);
        // A cutoff inside the second group: only the first whole group goes,
        // and the disk part still starts on a key frame.
        t.age_out((1.5 * 10_000_000.0) as i64, Some(10 * 10_000_000), 2_000_000);
        let (v, a) = t.held();
        assert_eq!(v.len(), 12);
        assert!(v[0].keyframe() && v[0].pts_hns() == 10_000_000);
        assert_eq!(a.len(), 2, "sound older than the kept video (less the lead) goes too");
        t.clear();
        assert_eq!(t.held().0.len(), 0);
        drop(t);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_full_drive_takes_nothing_and_a_save_still_reads_what_it_had() {
        let dir = tmp("full");
        let t = DiskTier::open(dir.clone()).unwrap();
        assert!(t.spill(pkt(TrackKind::Video, 0.0, true, 500, 1)));
        t.flush_for_test();
        t.set_full_for_test(true);
        assert!(!t.spill(pkt(TrackKind::Video, 0.2, false, 500, 2)), "short of space: the caller drops it");
        // What was held would end in a hole (the dropped packet): it goes, so
        // a save never joins disk and memory across a gap.
        assert_eq!(t.held().0.len(), 0);
        t.set_full_for_test(false);
        assert!(!t.spill(pkt(TrackKind::Video, 0.3, false, 500, 3)), "after a gap only a key frame starts it again");
        assert!(t.spill(pkt(TrackKind::Video, 1.0, true, 500, 4)));
        t.flush_for_test();
        let (v, _) = t.held();
        assert_eq!(v.len(), 1);
        assert!(v[0].keyframe());
        assert_eq!(v[0].with_data(|d| d[0]).unwrap(), 4);
        drop(t);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn segment_files_roll_and_old_ones_are_let_go() {
        let dir = tmp("roll");
        let t = DiskTier::open(dir.clone()).unwrap();
        // About 3 segments' worth in 4 MB packets, one group each.
        let n = (3 * SEG_BYTES / (4 << 20)) as usize + 1;
        for i in 0..n {
            assert!(t.spill(pkt(TrackKind::Video, i as f64, true, 4 << 20, i as u8)));
            if i % 8 == 7 {
                t.flush_for_test();
            }
        }
        t.flush_for_test();
        assert!(t.segments_for_test() >= 3, "{}", t.segments_for_test());
        // Everything but the newest group ages out: the old files go.
        t.age_out(((n - 1) as f64 * 10_000_000.0) as i64, None, 0);
        assert!(t.segments_for_test() <= 2, "{}", t.segments_for_test());
        let (v, _) = t.held();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].with_data(|d| d[0]).unwrap(), (n - 1) as u8);
        drop(t);
        std::thread::sleep(Duration::from_millis(100));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn files_are_gone_when_the_tier_is() {
        let dir = tmp("gone");
        let t = DiskTier::open(dir.clone()).unwrap();
        t.spill(pkt(TrackKind::Video, 0.0, true, 1000, 1));
        t.flush_for_test();
        let count = || std::fs::read_dir(&dir).map(|r| r.flatten().count()).unwrap_or(0);
        assert!(count() >= 1);
        let (v, _) = t.held();
        drop(t);
        // A Save still reading keeps its file until it is done.
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(v[0].with_data(|d| d.len()).unwrap(), 1000);
        drop(v);
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(count(), 0, "delete-on-close removed every segment");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
