//! Is a screen composed right now (a window of ours over it can be seen), or
//! held by a game in true exclusive full screen? Asked once, at a hub press,
//! when Windows says "exclusive" and the replay's own duplication of that
//! screen cannot tell (the replay is off, or it records another screen).
//!
//! One desktop duplication of that screen, for at most about 250 ms, then
//! let go: the same thing the replay does all the time, so a game is never
//! treated worse than with the replay on. It runs on the hub's open path
//! only (never during play), on a thread below normal priority.
//!
//! The first frame a new duplication gives is the desktop as it was, so it
//! never counts: only a second, presented frame (LastPresentTime != 0) says
//! "composed". Timeouts say nothing (a paused game presents nothing), and
//! nothing known means exclusive: the hub runs on its keys, the safe side.

/// Pure: what the probe saw. `presented`: a presented frame came after the
/// first; `lost`: the duplication failed (access lost, or refused).
pub(crate) fn verdict(presented: bool, lost: bool) -> Option<bool> {
    if presented {
        Some(false)
    } else if lost {
        Some(true)
    } else {
        None
    }
}

/// Some(false): composed (the live hub can show over it); Some(true): held
/// in exclusive full screen; None: could not tell.
#[cfg(windows)]
pub(crate) fn exclusive(monitor: (i32, i32, i32, i32)) -> Option<bool> {
    use std::time::{Duration, Instant};
    use windows::core::Interface;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
    use windows::Win32::Graphics::Direct3D11::{D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput1, IDXGIResource, DXGI_ERROR_ACCESS_DENIED, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_NOT_FOUND,
        DXGI_ERROR_SESSION_DISCONNECTED, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    };
    let t = Instant::now();
    let r = unsafe {
        (|| -> Option<bool> {
            let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
            let mut i = 0;
            loop {
                let adapter = match factory.EnumAdapters1(i) {
                    Ok(a) => a,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => return None,
                    Err(_) => return None,
                };
                i += 1;
                let mut j = 0;
                while let Ok(output) = adapter.EnumOutputs(j) {
                    j += 1;
                    let Ok(d) = output.GetDesc() else { continue };
                    let c = d.DesktopCoordinates;
                    if (c.left, c.top, c.right, c.bottom) != monitor {
                        continue;
                    }
                    let mut device: Option<ID3D11Device> = None;
                    D3D11CreateDevice(
                        &adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                        Some(&[D3D_FEATURE_LEVEL_11_0]),
                        D3D11_SDK_VERSION,
                        Some(&mut device),
                        None,
                        None,
                    )
                    .ok()?;
                    let device = device?;
                    let out1: IDXGIOutput1 = output.cast().ok()?;
                    let dup = match out1.DuplicateOutput(&device) {
                        Ok(d) => d,
                        Err(e) if e.code() == DXGI_ERROR_ACCESS_DENIED || e.code() == DXGI_ERROR_ACCESS_LOST || e.code() == DXGI_ERROR_SESSION_DISCONNECTED => {
                            return verdict(false, true);
                        }
                        Err(_) => return None,
                    };
                    let until = Instant::now() + Duration::from_millis(250);
                    let mut first = true;
                    while Instant::now() < until {
                        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
                        let mut res: Option<IDXGIResource> = None;
                        match dup.AcquireNextFrame(60, &mut info, &mut res) {
                            Ok(()) => {
                                let _ = dup.ReleaseFrame();
                                if !first && info.LastPresentTime != 0 {
                                    return verdict(true, false);
                                }
                                first = false;
                            }
                            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {}
                            Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => return verdict(false, true),
                            Err(_) => return None,
                        }
                    }
                    return verdict(false, false);
                }
            }
        })()
    };
    log::info!(
        "[snip] screen check in {:.0} ms: {}",
        t.elapsed().as_secs_f32() * 1000.0,
        match r {
            Some(false) => "composed (a flip-model game: the live hub shows over it)",
            Some(true) => "held in exclusive full screen",
            None => "could not tell (exclusive, the safe side)",
        }
    );
    r
}

#[cfg(not(windows))]
pub(crate) fn exclusive(_monitor: (i32, i32, i32, i32)) -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::verdict;

    #[test]
    fn only_a_presented_frame_says_composed() {
        assert_eq!(verdict(true, false), Some(false));
        assert_eq!(verdict(false, true), Some(true));
        // Timeouts only (a paused game, or truly exclusive): unknown.
        assert_eq!(verdict(false, false), None);
    }
}
