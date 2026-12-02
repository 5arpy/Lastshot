//! Names and the colour tag of saved screenshots. Pure, so it is tested
//! without a screen.
//!
//! The name comes from a template (Settings > Screenshots > File name) with
//! the same tokens as the viewer's picture names (`src/viewer/shotName.ts`),
//! plus the app: `{app}` (also `{name}`), `{date}`, `{clock}`, `{stamp}`,
//! `{w}`, `{h}`, `{n}`. The default gives what screenshots were always
//! named: `Roblox 2026-11-16 20-15-03`.

use chrono::{DateTime, Local};

pub const DEFAULT_TEMPLATE: &str = "{app} {date} {clock}";

pub struct NameCtx<'a> {
    pub app: &'a str,
    pub now: DateTime<Local>,
    pub w: u32,
    pub h: u32,
    pub n: u32,
}

/// Whether the template numbers its pictures (the first free number is used).
pub fn has_n(template: &str) -> bool {
    template.to_ascii_lowercase().contains("{n}")
}

/// A file name Windows accepts: no reserved characters, no reserved device
/// names, no trailing dots or spaces, a sane length.
fn safe(s: &str, fallback: &str) -> String {
    let cleaned: String = s.chars().map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '_' } else { c }).collect();
    let mut out: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    while out.contains("__") {
        out = out.replace("__", "_");
    }
    let mut out: String = out.trim_matches(|c: char| c == '_' || c == '.' || c.is_whitespace()).chars().take(150).collect();
    out = out.trim_end_matches(['.', ' ', '_']).to_string();
    let upper = out.to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str())
        || ((upper.starts_with("COM") || upper.starts_with("LPT")) && upper.len() == 4 && upper.as_bytes()[3].is_ascii_digit());
    if out.is_empty() {
        fallback.to_string()
    } else if reserved {
        format!("_{out}")
    } else {
        out
    }
}

/// Fills the template. A token this does not know stays as typed, so a typo
/// is seen in the name. An empty template means the default.
pub fn render(template: &str, c: &NameCtx) -> String {
    let t = if template.trim().is_empty() { DEFAULT_TEMPLATE } else { template };
    let date = c.now.format("%Y-%m-%d").to_string();
    let clock = c.now.format("%H-%M-%S").to_string();
    let mut out = String::new();
    let mut rest = t;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let Some(j) = after.find('}') else {
            out.push_str(&rest[i..]);
            rest = "";
            break;
        };
        let key = after[..j].to_ascii_lowercase();
        let val = match key.as_str() {
            "app" | "name" => Some(c.app.to_string()),
            "date" => Some(date.clone()),
            "clock" => Some(clock.clone()),
            "stamp" => Some(format!("{date}_{clock}")),
            "w" => Some(c.w.to_string()),
            "h" => Some(c.h.to_string()),
            "n" => Some(format!("{:03}", c.n)),
            _ => None,
        };
        match val {
            Some(v) => out.push_str(&v),
            None => out.push_str(&rest[i..i + j + 2]),
        }
        rest = &after[j + 1..];
    }
    out.push_str(rest);
    let fallback = crate::appname::file_stem(c.app, None, c.now);
    safe(&out, &fallback)
}

/// A "resize on save" setting made safe: "" (as taken), "N%" (1-100) or "Nw"
/// (a width in pixels, 16-16000). Anything else is "".
pub fn clean_resize(v: &str) -> String {
    let v = v.trim();
    if let Some(n) = v.strip_suffix('%').and_then(|n| n.trim().parse::<u32>().ok()) {
        return if (1..100).contains(&n) { format!("{n}%") } else { String::new() };
    }
    if let Some(n) = v.strip_suffix('w').and_then(|n| n.trim().parse::<u32>().ok()) {
        return if (16..=16000).contains(&n) { format!("{n}w") } else { String::new() };
    }
    String::new()
}

/// Width and height from a PNG's header, when it is one.
pub fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[..8] != b"\x89PNG\r\n\x1a\n" || &png[12..16] != b"IHDR" {
        return None;
    }
    Some((u32::from_be_bytes(png[16..20].try_into().ok()?), u32::from_be_bytes(png[20..24].try_into().ok()?)))
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

/// Tags a PNG as sRGB (an `sRGB` chunk, perceptual intent, right after the
/// header) so other apps show the colours the way the screen did. A PNG that
/// already says what its colours are, or that is not a PNG, comes back as it
/// was.
pub fn tag_srgb(png: Vec<u8>) -> Vec<u8> {
    const IHDR_END: usize = 8 + 8 + 13 + 4; // signature, chunk head, header, crc
    if png.len() < IHDR_END || &png[..8] != b"\x89PNG\r\n\x1a\n" || &png[12..16] != b"IHDR" {
        return png;
    }
    // Colour information already there (sRGB, iCCP, gAMA, cHRM) before the data: leave it.
    let mut at = IHDR_END;
    while at + 8 <= png.len() {
        let len = u32::from_be_bytes([png[at], png[at + 1], png[at + 2], png[at + 3]]) as usize;
        let kind = &png[at + 4..at + 8];
        if kind == b"IDAT" {
            break;
        }
        if matches!(kind, b"sRGB" | b"iCCP" | b"gAMA" | b"cHRM") {
            return png;
        }
        at = at.saturating_add(12).saturating_add(len);
    }
    let mut chunk = Vec::with_capacity(13);
    chunk.extend_from_slice(&1u32.to_be_bytes());
    chunk.extend_from_slice(b"sRGB");
    chunk.push(0);
    let crc = crc32(&chunk[4..]);
    chunk.extend_from_slice(&crc.to_be_bytes());
    let mut out = Vec::with_capacity(png.len() + chunk.len());
    out.extend_from_slice(&png[..IHDR_END]);
    out.extend_from_slice(&chunk);
    out.extend_from_slice(&png[IHDR_END..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn a_resize_setting_is_made_safe() {
        assert_eq!(clean_resize(" 50% "), "50%");
        assert_eq!(clean_resize("1280w"), "1280w");
        assert_eq!(clean_resize("0%"), "");
        assert_eq!(clean_resize("100%"), "");
        assert_eq!(clean_resize("4w"), "");
        assert_eq!(clean_resize("big"), "");
    }

    fn ctx(n: u32) -> NameCtx<'static> {
        NameCtx { app: "Roblox", now: Local.with_ymd_and_hms(2026, 12, 1, 14, 5, 3).unwrap(), w: 1920, h: 1080, n }
    }

    #[test]
    fn the_default_name_is_what_screenshots_always_had() {
        assert_eq!(render("", &ctx(1)), "Roblox 2026-12-01 14-05-03");
        assert_eq!(render("  ", &ctx(1)), crate::appname::file_stem("Roblox", None, ctx(1).now));
    }

    #[test]
    fn tokens_fill_and_a_typo_stays_visible() {
        assert_eq!(render("{app}_{stamp}_{w}x{h}", &ctx(1)), "Roblox_2026-12-01_14-05-03_1920x1080");
        assert_eq!(render("shot {n}", &ctx(7)), "shot 007");
        assert_eq!(render("{APP} {nope}", &ctx(1)), "Roblox {nope}");
        assert!(has_n("a{N}") && !has_n("a"));
    }

    #[test]
    fn the_name_is_always_one_windows_accepts() {
        assert_eq!(render("a/b:c*", &ctx(1)), "a_b_c");
        assert_eq!(render("CON", &ctx(1)), "_CON");
        assert_eq!(render("///", &ctx(1)), crate::appname::file_stem("Roblox", None, ctx(1).now));
        assert!(render(&"x".repeat(400), &ctx(1)).len() <= 150);
    }

    fn tiny_png() -> Vec<u8> {
        let mut v = Vec::new();
        let enc = image::codecs::png::PngEncoder::new(&mut v);
        image::ImageEncoder::write_image(enc, &[255, 0, 0, 0, 255, 0], 2, 1, image::ExtendedColorType::Rgb8).unwrap();
        v
    }

    #[test]
    fn a_png_is_tagged_srgb_once_and_still_decodes() {
        let p = tiny_png();
        assert_eq!(png_size(&p), Some((2, 1)));
        let t = tag_srgb(p.clone());
        assert_eq!(t.len(), p.len() + 13);
        assert_eq!(&t[33..41], &[0, 0, 0, 1, b's', b'R', b'G', b'B']);
        let img = image::load_from_memory_with_format(&t, image::ImageFormat::Png).unwrap().to_rgb8();
        assert_eq!(img.get_pixel(1, 0).0, [0, 255, 0]);
        // Already tagged: unchanged. Not a PNG: unchanged.
        assert_eq!(tag_srgb(t.clone()), t);
        assert_eq!(tag_srgb(vec![1, 2, 3]), vec![1, 2, 3]);
        // The chunk's checksum is the standard one.
        assert_eq!(crc32(b"IEND"), 0xAE42_6082);
    }
}
