//! Decodes that nobody is waiting on at game speed (clip pictures, media
//! headers) run as background work: Windows' background mode for the thread
//! (low CPU, I/O and memory priority, so a game always goes first) and a
//! small cap on how many run at once.
//!
//! Blocking-pool threads are reused, so background mode must end after each
//! job: `BgMode` is a guard that ends it on drop, which covers an error
//! return and a panic (unwinding drops it).

use std::sync::{Condvar, Mutex};

/// At most this many thumbnail decodes at once (the JS queue asks for the same).
pub const THUMB_PARALLEL: usize = 2;

/// Background mode for the current thread until dropped.
pub struct BgMode {
    end: fn(),
}

impl BgMode {
    pub fn enter() -> Self {
        Self::with(os_begin, os_end)
    }

    /// The begin/end pair is a parameter so a test can count them.
    pub fn with(begin: fn(), end: fn()) -> Self {
        begin();
        BgMode { end }
    }
}

impl Drop for BgMode {
    fn drop(&mut self) {
        (self.end)();
    }
}

#[cfg(windows)]
fn os_begin() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}
#[cfg(windows)]
fn os_end() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_END};
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_END);
    }
}
#[cfg(not(windows))]
fn os_begin() {}
#[cfg(not(windows))]
fn os_end() {}

/// Below-normal thread priority until dropped: yields CPU to playback and games but, unlike
/// `BgMode`, keeps normal disk priority (a background-mode reader starves behind the very
/// file that is playing, which made a wave take 10-20 s).
pub struct LowPriority;

impl LowPriority {
    pub fn enter() -> Self {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        }
        LowPriority
    }
}

impl Drop for LowPriority {
    fn drop(&mut self) {
        // Pool threads are reused: back to normal.
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_NORMAL};
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
        }
    }
}

/// A counting semaphore (std only): `acquire` waits for a free slot.
pub struct Slots {
    free: Mutex<usize>,
    cv: Condvar,
}

pub struct Slot<'a>(&'a Slots);

impl Slots {
    pub const fn new(n: usize) -> Self {
        Slots { free: Mutex::new(n), cv: Condvar::new() }
    }
    pub fn acquire(&self) -> Slot<'_> {
        let mut g = self.free.lock().unwrap_or_else(|e| e.into_inner());
        while *g == 0 {
            g = self.cv.wait(g).unwrap_or_else(|e| e.into_inner());
        }
        *g -= 1;
        Slot(self)
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *self.0.free.lock().unwrap_or_else(|e| e.into_inner()) += 1;
        self.0.cv.notify_one();
    }
}

static THUMBS: Slots = Slots::new(THUMB_PARALLEL);
static LOGGED: std::sync::Once = std::sync::Once::new();

/// Runs one thumbnail decode: waits for a slot, then runs in background mode.
/// The mode ends (and the slot frees) when `f` returns, errors or panics.
pub fn thumbnail_job<T>(f: impl FnOnce() -> T) -> T {
    LOGGED.call_once(|| log::info!("[lastshot] thumbnail workers: background, max parallel {THUMB_PARALLEL}"));
    let _slot = THUMBS.acquire();
    // Pictures nobody waits for step aside while the PC is critically short (a game first).
    crate::guard::wait_if_pressed(std::time::Duration::from_secs(5));
    let _bg = BgMode::enter();
    f()
}

/// Sound waves (the viewer's seek bar, the editor's tracks): a whole-file
/// decode, so at most this many at once, apart from the thumbnail slots.
pub const WAVE_PARALLEL: usize = 2;
static WAVES: Slots = Slots::new(WAVE_PARALLEL);

/// A wave slot only (the caller sets background mode on its own threads).
pub fn wave_slot() -> Slot<'static> {
    WAVES.acquire()
}

/// Runs one sound-wave decode: waits for a wave slot, then runs in background mode.
pub fn wave_job<T>(f: impl FnOnce() -> T) -> T {
    let _slot = WAVES.acquire();
    let _bg = BgMode::enter();
    f()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;

    static BEGINS: AtomicUsize = AtomicUsize::new(0);
    static ENDS: AtomicUsize = AtomicUsize::new(0);
    fn b() {
        BEGINS.fetch_add(1, SeqCst);
    }
    fn e() {
        ENDS.fetch_add(1, SeqCst);
    }

    // One test touches the shared counters, so the pairs are exact.
    #[test]
    fn background_mode_always_ends_even_on_early_return_and_panic() {
        {
            let _g = BgMode::with(b, e);
            assert_eq!((BEGINS.load(SeqCst), ENDS.load(SeqCst)), (1, 0));
        }
        assert_eq!(ENDS.load(SeqCst), 1);
        let early = || -> Result<(), ()> {
            let _g = BgMode::with(b, e);
            Err(())?;
            Ok(())
        };
        assert!(early().is_err());
        assert_eq!((BEGINS.load(SeqCst), ENDS.load(SeqCst)), (2, 2));
        let r = std::panic::catch_unwind(|| {
            let _g = BgMode::with(b, e);
            panic!("decoder blew up");
        });
        assert!(r.is_err());
        assert_eq!((BEGINS.load(SeqCst), ENDS.load(SeqCst)), (3, 3));
    }

    #[test]
    fn at_most_the_cap_run_at_once_and_a_panic_frees_its_slot() {
        let slots = Arc::new(Slots::new(2));
        let now = Arc::new(AtomicIsize::new(0));
        let peak = Arc::new(AtomicIsize::new(0));
        let hs: Vec<_> = (0..8)
            .map(|i| {
                let (slots, now, peak) = (slots.clone(), now.clone(), peak.clone());
                std::thread::spawn(move || {
                    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let _s = slots.acquire();
                        let n = now.fetch_add(1, SeqCst) + 1;
                        peak.fetch_max(n, SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        now.fetch_sub(1, SeqCst);
                        if i == 3 {
                            panic!("one job panics");
                        }
                    }));
                    r.is_err()
                })
            })
            .collect();
        let panics = hs.into_iter().map(|h| h.join().unwrap()).filter(|p| *p).count();
        assert_eq!(panics, 1);
        assert!(peak.load(SeqCst) <= 2, "peak was {}", peak.load(SeqCst));
        // All slots are back: two can be taken at once again.
        let _a = slots.acquire();
        let _b = slots.acquire();
    }
}
