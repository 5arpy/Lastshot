//! What an H.264 file says about itself: the level (phones, TVs and browsers
//! refuse a level they do not know) and the colour (BT.709, limited range, so
//! a player does not guess BT.601 and wash out or crush the picture).
//!
//! The tags are best effort: an encoder that does not accept them gets the
//! type without them ([`clear`]), never a failed recording.

/// The smallest H.264 level (x10, 41 = 4.1) that carries this size and frame
/// rate and bit rate (macroblocks, macroblocks per second and the level's
/// bit rate cap, Annex A: an encoder given a level may clamp the bit rate to
/// it, so the level must carry the configured rate). 0 beyond 5.2:
/// no level is claimed then and the encoder picks its own.
pub fn level_for(width: u32, height: u32, fps: u32, bitrate_bps: u32) -> u32 {
    let mbs = (width.div_ceil(16) * height.div_ceil(16)) as u64;
    let rate = mbs * fps.max(1) as u64;
    // (level, max frame MBs, max MB/s, max bit rate in kbit/s): the Main
    // profile figures, so a High stream is never claimed at too low a level.
    const T: [(u32, u64, u64, u64); 7] = [
        (31, 3600, 108_000, 14_000),
        (40, 8192, 245_760, 20_000),
        (41, 8192, 245_760, 50_000),
        (42, 8704, 522_240, 50_000),
        (50, 22_080, 589_824, 135_000),
        (51, 36_864, 983_040, 240_000),
        (52, 36_864, 2_073_600, 240_000),
    ];
    let kbps = bitrate_bps as u64 / 1000;
    // 4.0 and 4.1 share limits; 4.1 is the one players and phones all know.
    T.iter().find(|t| t.0 != 40 && mbs <= t.1 && rate <= t.2 && kbps <= t.3).map(|t| t.0).unwrap_or(0)
}

#[cfg(all(windows, not(feature = "headless-sim")))]
pub use win::{clear, set};

#[cfg(all(windows, not(feature = "headless-sim")))]
mod win {
    use windows::Win32::Media::MediaFoundation::*;

    /// Level, and when `range` is given the BT.709 colour tags too
    /// (`Some(true)`: the pixels use 0-255 instead of 16-235; `None`: the
    /// source's own colour is not known here, so none is claimed).
    pub unsafe fn set(t: &IMFMediaType, width: u32, height: u32, fps: u32, bitrate_bps: u32, range: Option<bool>) {
        let level = super::level_for(width, height, fps, bitrate_bps);
        if level != 0 {
            let _ = t.SetUINT32(&MF_MT_MPEG2_LEVEL, level);
        }
        let Some(full_range) = range else { return };
        let _ = t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
        let _ = t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
        let _ = t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
        let range = if full_range { MFNominalRange_0_255 } else { MFNominalRange_16_235 };
        let _ = t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, range.0 as u32);
    }

    /// Takes the tags off again (an encoder that refused them).
    pub unsafe fn clear(t: &IMFMediaType) {
        for k in [&MF_MT_MPEG2_LEVEL, &MF_MT_VIDEO_PRIMARIES, &MF_MT_TRANSFER_FUNCTION, &MF_MT_YUV_MATRIX, &MF_MT_VIDEO_NOMINAL_RANGE] {
            let _ = t.DeleteItem(k);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::level_for;

    #[test]
    fn levels_follow_size_and_rate() {
        assert_eq!(level_for(1280, 720, 30, 0), 31);
        assert_eq!(level_for(1920, 1080, 30, 0), 41);
        assert_eq!(level_for(1920, 1080, 60, 0), 42);
        assert_eq!(level_for(1920, 1080, 120, 0), 51);
        assert_eq!(level_for(2560, 1440, 60, 0), 51);
        assert_eq!(level_for(3840, 2160, 30, 0), 51);
        assert_eq!(level_for(3840, 2160, 60, 0), 52);
        assert_eq!(level_for(2560, 1440, 240, 0), 0);
        // 1080p60 at 80 Mbit/s: 4.2 would cap it at 50, so 5.0.
        assert_eq!(level_for(1920, 1080, 60, 80_000_000), 50);
        assert_eq!(level_for(1920, 1080, 60, 40_000_000), 42);
        assert_eq!(level_for(1920, 1080, 30, 8_000_000), 41);
        assert_eq!(level_for(1280, 720, 30, 8_000_000), 31);
        // Beyond 5.2: no claim.
        assert_eq!(level_for(1920, 1080, 30, 300_000_000), 0);
    }
}
