//! Export threads run below normal priority.

/// Runs the current thread below normal priority until dropped (exports only
/// take what the user's game and apps leave spare).
pub struct BelowNormal(#[allow(dead_code)] i32);

impl BelowNormal {
    #[cfg(windows)]
    pub fn enter() -> BelowNormal {
        use windows::Win32::System::Threading::{GetCurrentThread, GetThreadPriority, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
        unsafe {
            let before = GetThreadPriority(GetCurrentThread());
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
            BelowNormal(before)
        }
    }
    #[cfg(not(windows))]
    pub fn enter() -> BelowNormal {
        BelowNormal(0)
    }
}

impl Drop for BelowNormal {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY};
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY(self.0));
        }
    }
}
