//! Scrolling capture: a long page, chat or document in one picture.
//!
//! The user picks an area of a window on the snip layer and starts it; the
//! layer leaves the screen and this grabs the live area again and again
//! while the window scrolls, and stitches the pictures into one.
//!
//! Two ways, one engine:
//! - **By itself** (default): the wheel is sent to that one window only
//!   (posted messages, never real input: the rest of the desktop and any
//!   game never get anything). Its step is measured after the first turn and
//!   then sized to about half the area, so every picture overlaps the last.
//!   It stops on its own when two pictures in a row show no movement (the
//!   end of the page), at the height cap, or on Esc / Stop.
//! - **By hand**: the user scrolls (the wheel, the scroll bar, keys); every
//!   settled picture that overlaps the last one adds its new rows.
//!   An app that does not scroll by itself switches to this on its own.
//!
//! Stitching ([`Stitch`]) is pure and unit tested on made-up pages:
//! - each row is reduced to the mean brightness of 64 column buckets (the
//!   scroll bar's strip on the right left out: its thumb moves every step);
//! - rows that stay put between two pictures at the top and at the bottom
//!   are a sticky header or footer: they never repeat in the result (the
//!   header comes once, from the first picture; the footer once, at the end);
//! - the offset between two pictures is the one whose overlapping rows
//!   differ least, counting only rows with something on them (blank rows
//!   match any offset); small differences (text drawn a sub-pixel apart at
//!   125 %, a hover) are tolerated; an overlap that does not fit well is
//!   refused rather than glued wrong.
//! - only the rows that are new are written, to a file in %TEMP% (the RAM
//!   rule: a 30 000 px page never sits in memory), and the PNG is written
//!   from it row by row at the end. The file is gone afterwards, whatever
//!   happened.

use std::io::{self, Read, Write};

/// Columns are reduced to this many buckets per row.
const K: usize = 64;
/// The best offset's mean difference over its informative rows must be at
/// most this (0-255 scale) to be trusted.
const MATCH: f32 = 6.0;
/// Rows with something on them: their buckets differ at least this much.
const INFORMATIVE: u8 = 10;
/// The result's height cap (taller pictures choke most apps).
pub(crate) const MAX_HEIGHT: usize = 30_000;
/// And its pixel cap: the rows on disk stay under about 120 MB, and the PNG
/// made from them (in memory at the end) well under that.
pub(crate) const MAX_PIXELS: usize = 40_000_000;
/// A sticky header or footer is the same to this mean bucket difference
/// (screen pixels repeat exactly; a little room for a blinking caret).
const STILL: u32 = 1;
/// Rows with something on them on a low-contrast page (a dark theme's grey
/// text), used when too few rows pass INFORMATIVE.
const INFORMATIVE_LOW: u8 = 4;

/// The tallest picture an area `w` wide may make.
pub(crate) fn max_height(w: usize) -> usize {
    MAX_HEIGHT.min(MAX_PIXELS / w.max(1)).max(1)
}

/// One row's buckets.
type Row = [u8; K];

/// The columns a picture `w` wide is compared on: all of it but the scroll
/// bar's strip on the right (about 3 %, at least 20 px) on wide areas.
fn used_width(w: usize) -> usize {
    if w > 300 {
        w - (w * 3 / 100).max(20)
    } else {
        w
    }
}

/// Every row's buckets (BGRA, tightly packed).
pub(crate) fn features(px: &[u8], w: usize, h: usize) -> Vec<Row> {
    let uw = used_width(w).max(1);
    let k = K.min(uw);
    let mut out = vec![[0u8; K]; h];
    for (y, row) in out.iter_mut().enumerate() {
        let line = &px[y * w * 4..(y + 1) * w * 4];
        for (b, slot) in row.iter_mut().enumerate().take(k) {
            let (x0, x1) = (b * uw / k, ((b + 1) * uw / k).max(b * uw / k + 1));
            let mut sum = 0u32;
            for x in x0..x1 {
                let p = &line[x * 4..x * 4 + 4];
                sum += (p[2] as u32 * 77 + p[1] as u32 * 150 + p[0] as u32 * 29) >> 8;
            }
            *slot = (sum / (x1 - x0) as u32) as u8;
        }
    }
    out
}

fn dist(a: &Row, b: &Row) -> u32 {
    a.iter().zip(b.iter()).map(|(x, y)| (*x as i32 - *y as i32).unsigned_abs()).sum()
}

fn spread(r: &Row) -> u8 {
    let (lo, hi) = r.iter().fold((255u8, 0u8), |(lo, hi), &v| (lo.min(v), hi.max(v)));
    hi - lo
}

fn informative(r: &Row) -> bool {
    spread(r) >= INFORMATIVE
}

/// The row did not change at all (a sticky bar's row, or nothing moved).
fn still(a: &Row, b: &Row) -> bool {
    dist(a, b) <= STILL * K as u32 / 2
}

/// Rows that stay put at the top and at the bottom of two pictures (a sticky
/// header and footer), each at most 40 % of the height. A bar ends at its
/// last row with something on it: blank rows that happen to match (a page's
/// empty margin) are the page's, so they are never cut out of it.
pub(crate) fn sticky(a: &[Row], b: &[Row]) -> (usize, usize) {
    let h = a.len().min(b.len());
    let cap = h * 2 / 5;
    let top = sticky_run(cap, |i| (&a[i], &b[i]));
    let bottom = sticky_run(cap, |i| (&a[h - 1 - i], &b[h - 1 - i]));
    (top, bottom)
}

/// One bar's rows, counted from the edge (`at(0)` is the edge row). A bar
/// may have a row that changes (a clock, a badge, a hover): up to one in ten
/// of its rows, if its unchanged rows with something on them outnumber the
/// changed ones four to one. It ends at an unchanged row with something on
/// it, so a moving row or a blank margin is never cut out of the page.
fn sticky_run<'a>(cap: usize, at: impl Fn(usize) -> (&'a Row, &'a Row)) -> usize {
    let changed = |i: usize| {
        let (x, y) = at(i);
        !still(x, y)
    };
    let end_ok = |n: usize| {
        let (x, y) = at(n - 1);
        still(x, y) && spread(x) >= INFORMATIVE_LOW
    };
    // Strict: unchanged rows only.
    let mut strict = (0..cap).take_while(|&i| !changed(i)).count();
    while strict > 0 && !end_ok(strict) {
        strict -= 1;
    }
    // Tolerant: a few changed rows inside.
    let (mut n, mut bad) = (0usize, 0usize);
    let mut best = 0usize;
    while n < cap {
        if changed(n) {
            bad += 1;
        }
        n += 1;
        if bad * 10 > n.max(10) {
            break;
        }
        if end_ok(n) {
            best = n;
        }
    }
    if best > strict {
        let bad = (0..best).filter(|&i| changed(i)).count();
        let good = (0..best).filter(|&i| !changed(i) && spread(at(i).0) >= INFORMATIVE_LOW).count();
        if bad * 4 <= good {
            return best;
        }
    }
    strict
}

/// The two pictures are the same (nothing moved): every row unchanged but
/// a few (a blinking caret, a spinner).
pub(crate) fn unmoved(a: &[Row], b: &[Row]) -> bool {
    a.len() == b.len() && a.iter().zip(b).filter(|(x, y)| !still(x, y)).count() <= (a.len() / 100).max(2)
}

/// How far `b` is scrolled down from `a`, in rows, within the moving band
/// [top, end): rows `b[r]` and `a[r + dy]` show the same content. None: no
/// offset fits (scrolled too far, or nothing to tell by). `prior`: the last
/// step's offset, preferred among near-equal ones (repeating rows).
pub(crate) fn offset(a: &[Row], b: &[Row], top: usize, end: usize, prior: Option<usize>) -> Option<usize> {
    if end <= top + 8 {
        return None;
    }
    let len = end - top;
    let min_overlap = (len / 8).max(12);
    if len <= min_overlap {
        return None;
    }
    // Rows with something on them; on a low-contrast page (grey on dark)
    // the bar is lowered so there is enough to tell by.
    let mut inf: Vec<bool> = b.iter().map(informative).collect();
    if inf[top..end].iter().filter(|&&v| v).count() < 24 {
        inf = b.iter().map(|r| spread(r) >= INFORMATIVE_LOW).collect();
    }
    // Rough pass on one number per row (its mean), then the full buckets
    // for the best few: fast on a 4K area too.
    let mean = |r: &Row| r.iter().map(|&v| v as u32).sum::<u32>() / K as u32;
    let (ma, mb): (Vec<u32>, Vec<u32>) = (a.iter().map(mean).collect(), b.iter().map(mean).collect());
    let mut rough: Vec<(u64, usize)> = Vec::new();
    for dy in 1..=len - min_overlap {
        let (mut s, mut n) = (0u64, 0u64);
        for r in top..end - dy {
            if inf[r] {
                s += (mb[r] as i64 - ma[r + dy] as i64).unsigned_abs();
                n += 1;
            }
        }
        if n >= 6 {
            rough.push((s * 1000 / n, dy));
        }
    }
    rough.sort_unstable();
    let mut best: Vec<(f32, usize)> = Vec::new();
    for &(_, dy) in rough.iter().take(12) {
        let (mut s, mut n) = (0u64, 0u64);
        for r in top..end - dy {
            if inf[r] {
                s += dist(&b[r], &a[r + dy]) as u64;
                n += 1;
            }
        }
        if n >= 6 {
            best.push((s as f32 / (n * K as u64) as f32, dy));
        }
    }
    best.sort_by(|x, y| x.0.total_cmp(&y.0));
    let &(score, dy) = best.first()?;
    if score > MATCH {
        return None;
    }
    // Near-equal offsets (a list of rows that look alike): the one closest
    // to the last step's.
    if let Some(p) = prior {
        if let Some(&(_, d)) = best.iter().filter(|(s, _)| *s <= score + 0.35).min_by_key(|(_, d)| d.abs_diff(p)) {
            return Some(d);
        }
    }
    Some(dy)
}

/// Where the stitched rows go (BGRA rows of the area's width).
pub(crate) trait Rows {
    fn put(&mut self, bgra: &[u8]) -> io::Result<()>;
}

impl Rows for Vec<u8> {
    fn put(&mut self, bgra: &[u8]) -> io::Result<()> {
        self.extend_from_slice(bgra);
        Ok(())
    }
}

/// What one picture did.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Step {
    /// The first picture (kept until the second says where its footer is).
    First,
    /// Nothing moved.
    Same,
    /// No overlap with the last picture fits (scrolled too far, or up).
    NoMatch,
    /// Scrolled `dy` rows; `added` new rows went into the result.
    Added { dy: usize, added: usize },
}

/// Stitches pictures of one area (each `w` x `h`, BGRA) into one tall one.
pub(crate) struct Stitch<R: Rows> {
    w: usize,
    h: usize,
    rows: R,
    /// The first picture, until the second one (its footer is unknown).
    first: Option<Vec<u8>>,
    /// The last picture that was used.
    last: Vec<Row>,
    /// The row of the last used picture where the result ends.
    tail: usize,
    /// The last used picture's footer rows (written once, at the end).
    footer: Vec<u8>,
    /// Rows in the result so far (the footer not counted).
    height: usize,
    prior: Option<usize>,
}

impl<R: Rows> Stitch<R> {
    pub(crate) fn new(w: usize, h: usize, rows: R) -> Self {
        Self { w, h, rows, first: None, last: Vec::new(), tail: 0, footer: Vec::new(), height: 0, prior: None }
    }

    /// Rows so far, the footer and a first picture still held included.
    pub(crate) fn height(&self) -> usize {
        if self.first.is_some() {
            self.h
        } else {
            self.height + self.footer.len() / (self.w * 4).max(1)
        }
    }

    /// The picture is the last one but for a few changing rows (an
    /// animation or a timer at the end of a page): nothing scrolled.
    pub(crate) fn mostly_unmoved(&self, px: &[u8]) -> bool {
        if self.last.is_empty() || px.len() != self.w * self.h * 4 {
            return false;
        }
        let f = features(px, self.w, self.h);
        let changed = self.last.iter().zip(&f).filter(|(x, y)| !still(x, y)).count();
        changed * 5 <= self.h
    }

    pub(crate) fn push(&mut self, px: &[u8]) -> io::Result<Step> {
        let (w, h) = (self.w, self.h);
        debug_assert_eq!(px.len(), w * h * 4);
        let f = features(px, w, h);
        if self.last.is_empty() {
            self.first = Some(px.to_vec());
            self.last = f;
            return Ok(Step::First);
        }
        if unmoved(&self.last, &f) {
            return Ok(Step::Same);
        }
        let (top, bottom) = sticky(&self.last, &f);
        let end = h - bottom;
        let Some(dy) = offset(&self.last, &f, top, end, self.prior) else { return Ok(Step::NoMatch) };
        let row = w * 4;
        if let Some(first) = self.first.take() {
            self.rows.put(&first[..end * row])?;
            self.height = end;
            self.tail = end;
        }
        let start = self.tail.saturating_sub(dy).max(top);
        let added = end.saturating_sub(start);
        if added > 0 {
            self.rows.put(&px[start * row..end * row])?;
            self.height += added;
        }
        // Where the result ends in this picture: its band's end, or further
        // down if an earlier picture's band reached further (a footer seen
        // taller this time). The footer starts there, so no row is written
        // twice.
        self.tail = end.max(start).min(h);
        self.footer = px[self.tail * row..].to_vec();
        self.last = f;
        self.prior = Some(dy);
        Ok(Step::Added { dy, added })
    }

    /// Ends the picture: the footer (or the one picture there was) goes in.
    /// Returns the rows and the height.
    pub(crate) fn finish(mut self) -> io::Result<(R, usize)> {
        if let Some(first) = self.first.take() {
            self.rows.put(&first)?;
            return Ok((self.rows, self.h));
        }
        let footer = std::mem::take(&mut self.footer);
        self.rows.put(&footer)?;
        let n = self.height + footer.len() / (self.w * 4).max(1);
        Ok((self.rows, n))
    }
}

// ------------------------------------------------------------- the driver

/// How the capture is moved along.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Method {
    /// Wheel turns posted to the window.
    Wheel,
    /// Scroll-bar line steps posted to the window (classic controls).
    Lines,
}

/// Why the capture ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum End {
    /// The page stopped moving: its end.
    Bottom,
    /// Esc or Stop.
    Stopped,
    /// Cancel: nothing is kept.
    Cancelled,
    /// The height cap.
    Cap,
    /// Two pictures could not be lined up (kept up to there).
    Lost,
    /// The window is no longer the one under the area (another window came
    /// over it, it was minimised or closed): kept up to there.
    Covered,
}

/// What the caller's controls say (shared with the bar and the Esc key).
#[derive(Default)]
pub(crate) struct Ctl {
    pub stop: std::sync::atomic::AtomicBool,
    pub cancel: std::sync::atomic::AtomicBool,
    pub manual: std::sync::atomic::AtomicBool,
}

impl Ctl {
    fn get(b: &std::sync::atomic::AtomicBool) -> bool {
        b.load(std::sync::atomic::Ordering::Acquire)
    }
}

/// What the bar shows while it runs.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct Progress {
    pub height: usize,
    pub pictures: usize,
    /// By hand (the user scrolls).
    pub manual: bool,
    /// One line for the user (empty: nothing to say).
    pub note: String,
}

/// The world the driver acts on: grabbing the area, scrolling the window
/// (positive turns = down), waiting (tests skip the time), being told.
pub(crate) trait World {
    fn grab(&mut self) -> Option<Vec<u8>>;
    fn scroll(&mut self, method: Method, turns: i32) -> bool;
    fn wait(&mut self, ms: u64);
    fn report(&mut self, p: &Progress);
    /// Esc pressed since the last call (the driver's own key).
    fn esc(&mut self) -> bool {
        false
    }
    /// The window that is scrolled is no longer the one in the area.
    fn covered(&mut self) -> bool {
        false
    }
}

/// A picture once the window stopped moving: grabbed until two in a row
/// are the same (smooth scrolling ends), at most about 700 ms.
fn settled<W: World>(world: &mut W) -> Option<Vec<u8>> {
    let mut last = world.grab()?;
    for _ in 0..16 {
        world.wait(45);
        let next = world.grab()?;
        if next == last {
            return Some(next);
        }
        last = next;
    }
    Some(last)
}

/// Runs a capture until it ends; the stitched rows are in `stitch`.
pub(crate) fn drive<W: World, R: Rows>(world: &mut W, stitch: &mut Stitch<R>, ctl: &Ctl) -> io::Result<End> {
    let band = stitch.h;
    let mut pictures = 0usize;
    let mut note = String::new();
    let mut method = Method::Wheel;
    let mut turns: i32 = 1;
    let mut moved_once = false;
    let mut still = 0;
    let mut tried_lines = false;
    let tell = |world: &mut W, stitch: &Stitch<R>, pictures: usize, note: &str, manual: bool| {
        world.report(&Progress { height: stitch.height(), pictures, manual, note: note.to_string() });
    };
    // The first picture, where the window is now.
    let Some(first) = settled(world) else { return Ok(End::Lost) };
    stitch.push(&first)?;
    pictures += 1;
    tell(world, stitch, pictures, "", Ctl::get(&ctl.manual));
    loop {
        if world.esc() {
            ctl.stop.store(true, std::sync::atomic::Ordering::Release);
        }
        if Ctl::get(&ctl.cancel) {
            return Ok(End::Cancelled);
        }
        if Ctl::get(&ctl.stop) {
            return Ok(End::Stopped);
        }
        if stitch.height() >= max_height(stitch.w) {
            return Ok(End::Cap);
        }
        // The area is grabbed from the screen: once another window is over
        // it, the pictures would be that window's.
        if world.covered() {
            return Ok(End::Covered);
        }
        let manual = Ctl::get(&ctl.manual);
        if manual {
            world.wait(80);
            let Some(px) = world.grab() else { return Ok(End::Lost) };
            // A picture the user is still scrolling through is skipped.
            world.wait(40);
            let Some(again) = world.grab() else { return Ok(End::Lost) };
            if again != px {
                continue;
            }
            if world.covered() {
                return Ok(End::Covered);
            }
            match stitch.push(&px)? {
                Step::Added { .. } => {
                    pictures += 1;
                    note.clear();
                }
                Step::NoMatch => note = "Scrolled too far: scroll back up a little, the picture goes on from where it was.".into(),
                _ => {}
            }
            tell(world, stitch, pictures, &note, true);
            continue;
        }
        if !world.scroll(method, turns) {
            // The window is gone.
            return Ok(End::Lost);
        }
        world.wait(60);
        let Some(px) = settled(world) else { return Ok(End::Lost) };
        if world.covered() {
            return Ok(End::Covered);
        }
        match stitch.push(&px)? {
            Step::Added { dy, .. } => {
                pictures += 1;
                moved_once = true;
                still = 0;
                note.clear();
                // About half the area per step: every picture overlaps.
                let per_turn = (dy / turns.max(1) as usize).max(1);
                turns = ((band * 45 / 100) / per_turn).clamp(1, 25) as i32;
            }
            Step::Same if !moved_once => {
                // It did not move at all: try the scroll bar's line steps,
                // then hand over to the user.
                if !tried_lines {
                    tried_lines = true;
                    method = Method::Lines;
                    turns = 3;
                } else {
                    ctl.manual.store(true, std::sync::atomic::Ordering::Release);
                    note = "Nothing moved by itself. Scroll the window with your mouse (or Stop to keep this picture).".into();
                }
            }
            Step::Same => {
                // The end, unless the page is still loading more.
                still += 1;
                if still >= 2 {
                    return Ok(End::Bottom);
                }
                world.wait(400);
            }
            Step::NoMatch if moved_once && stitch.mostly_unmoved(&px) => {
                // The end of the page, with something moving on it (a timer,
                // typing dots, a video): it did not scroll any more.
                still += 1;
                if still >= 2 {
                    return Ok(End::Bottom);
                }
                world.wait(400);
            }
            Step::NoMatch => {
                // Too far in one step: back up, then smaller steps.
                if turns <= 1 {
                    return Ok(End::Lost);
                }
                world.scroll(method, -turns);
                world.wait(60);
                let _ = settled(world);
                turns = (turns / 2).max(1);
            }
            Step::First => {}
        }
        tell(world, stitch, pictures, &note, Ctl::get(&ctl.manual));
    }
}

// --------------------------------------------------------- rows on disk

/// The stitched rows in a file in %TEMP% (as RGB), removed when dropped.
pub(crate) struct TempRows {
    path: std::path::PathBuf,
    file: Option<io::BufWriter<std::fs::File>>,
    w: usize,
    rgb: Vec<u8>,
}

/// Rows files left in %TEMP% by a run that crashed or was killed (Drop
/// never ran): removed at start-up. A file of a running copy (a test copy)
/// is written to all the time, so only ones untouched for 10 minutes go.
pub(crate) fn sweep_temp() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    let mine = format!("lastshot-scroll-{}-", std::process::id());
    let mut n = 0;
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("lastshot-scroll-") || !name.ends_with(".rgb") || name.starts_with(&mine) {
            continue;
        }
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > std::time::Duration::from_secs(600));
        if old && std::fs::remove_file(e.path()).is_ok() {
            n += 1;
        }
    }
    if n > 0 {
        log::info!("[snip] removed {n} scrolling-capture temp file(s) left by an earlier run");
    }
}

impl TempRows {
    pub(crate) fn new(w: usize) -> io::Result<Self> {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("lastshot-scroll-{}-{n}.rgb", std::process::id()));
        let file = std::fs::File::create(&path)?;
        Ok(Self { path, file: Some(io::BufWriter::with_capacity(1 << 20, file)), w, rgb: Vec::new() })
    }

    /// The PNG of `rows` rows, read back from the file row by row.
    pub(crate) fn png(&mut self, rows: usize) -> io::Result<Vec<u8>> {
        if let Some(mut f) = self.file.take() {
            f.flush()?;
        }
        let mut src = io::BufReader::with_capacity(1 << 20, std::fs::File::open(&self.path)?);
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, self.w as u32, rows as u32);
            enc.set_color(png::ColorType::Rgb);
            enc.set_depth(png::BitDepth::Eight);
            enc.set_compression(png::Compression::Fast);
            let mut writer = enc.write_header().map_err(io::Error::other)?;
            let mut stream = writer.stream_writer().map_err(io::Error::other)?;
            let mut line = vec![0u8; self.w * 3];
            for _ in 0..rows {
                src.read_exact(&mut line)?;
                stream.write_all(&line)?;
            }
            stream.finish().map_err(io::Error::other)?;
        }
        Ok(out)
    }
}

impl Rows for TempRows {
    fn put(&mut self, bgra: &[u8]) -> io::Result<()> {
        self.rgb.clear();
        self.rgb.reserve(bgra.len() / 4 * 3);
        for p in bgra.chunks_exact(4) {
            self.rgb.extend_from_slice(&[p[2], p[1], p[0]]);
        }
        match self.file.as_mut() {
            Some(f) => f.write_all(&self.rgb),
            None => Err(io::Error::other("the picture is already finished")),
        }
    }
}

impl Drop for TempRows {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.path);
    }
}

// --------------------------------------------------- on the real desktop

/// The window a scrolling capture scrolls, and where its wheel is aimed.
pub(crate) struct Target {
    /// The window under the area's middle (the deepest child there).
    pub hwnd: isize,
    /// Its top-level window.
    pub root: isize,
    /// The area's middle (screen px): where a wheel turn is "at".
    pub x: i32,
    pub y: i32,
    /// For the log: the app and the window class.
    pub what: String,
}

pub(crate) mod win {
    use super::{drive, Ctl, End, Method, Progress, Stitch, Target, TempRows, World};
    use crate::snip_geo::MonRect;

    /// The window under (x, y) once the snip layer is gone: never one of
    /// Lastshot's own.
    #[cfg(windows)]
    pub(crate) fn target_at(x: i32, y: i32) -> Result<Target, String> {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetClassNameW, GetWindowThreadProcessId, WindowFromPoint, GA_ROOT};
        unsafe {
            let h = WindowFromPoint(POINT { x, y });
            if h.is_invalid() {
                return Err("There is no window under that area to scroll.".into());
            }
            let root = GetAncestor(h, GA_ROOT);
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, Some(&mut pid));
            if pid == std::process::id() {
                return Err("That area is over a Lastshot window: pick an area of the app you want to scroll.".into());
            }
            let mut cls = [0u16; 64];
            let n = GetClassNameW(h, &mut cls).max(0) as usize;
            let class = String::from_utf16_lossy(&cls[..n]);
            if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
                return Err("That area is the desktop or the taskbar: pick an area of a window that scrolls.".into());
            }
            let what = format!("{} [{class}]", crate::foreground::exe_of_pid(pid).unwrap_or_default());
            Ok(Target { hwnd: h.0 as isize, root: root.0 as isize, x, y, what })
        }
    }

    #[cfg(not(windows))]
    pub(crate) fn target_at(_x: i32, _y: i32) -> Result<Target, String> {
        Err("Scrolling capture needs Windows.".into())
    }

    /// The live area, the target window, and the capture's own Esc key.
    struct Desk<'a, F: FnMut(&Progress)> {
        area: MonRect,
        target: &'a Target,
        report: F,
        /// The Esc key is ours while the capture runs (RegisterHotKey on
        /// this thread; let go when the capture ends).
        esc: bool,
    }

    const ESC_ID: i32 = 0x5C01;

    impl<F: FnMut(&Progress)> World for Desk<'_, F> {
        fn grab(&mut self) -> Option<Vec<u8>> {
            crate::snip::grab_bgra(self.area).ok()
        }

        #[cfg(windows)]
        fn scroll(&mut self, method: Method, turns: i32) -> bool {
            use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetWindowLongPtrW, IsWindow, PostMessageW, GA_PARENT, GWL_STYLE, WM_MOUSEWHEEL, WM_VSCROLL, WS_VSCROLL};
            let h = HWND(self.target.hwnd as _);
            unsafe {
                if !IsWindow(h).as_bool() {
                    return false;
                }
                // Posted to that window only: never real input, so nothing
                // else on the desktop (or a game) ever gets a turn.
                match method {
                    Method::Wheel => {
                        let delta: i16 = if turns > 0 { -120 } else { 120 };
                        let lp = (self.target.x as i16 as u16 as isize) | ((self.target.y as i16 as u16 as isize) << 16);
                        for _ in 0..turns.unsigned_abs() {
                            let _ = PostMessageW(h, WM_MOUSEWHEEL, WPARAM((delta as u16 as usize) << 16), LPARAM(lp));
                        }
                    }
                    Method::Lines => {
                        // The nearest window with a vertical scroll bar.
                        let mut w = h;
                        for _ in 0..8 {
                            if GetWindowLongPtrW(w, GWL_STYLE) as u32 & WS_VSCROLL.0 != 0 {
                                break;
                            }
                            let up = GetAncestor(w, GA_PARENT);
                            if up.is_invalid() {
                                w = h;
                                break;
                            }
                            w = up;
                        }
                        let code = if turns > 0 { 1usize } else { 0 }; // SB_LINEDOWN / SB_LINEUP
                        for _ in 0..turns.unsigned_abs() {
                            let _ = PostMessageW(w, WM_VSCROLL, WPARAM(code), LPARAM(0));
                        }
                    }
                }
            }
            true
        }

        #[cfg(not(windows))]
        fn scroll(&mut self, _method: Method, _turns: i32) -> bool {
            false
        }

        /// The window under the area's middle is no longer the target's
        /// (another window came over it), or the target is minimised or
        /// gone. Lastshot's own windows (the bar, the ring) never count:
        /// they are left out of the pictures.
        #[cfg(windows)]
        fn covered(&mut self) -> bool {
            use windows::Win32::Foundation::{HWND, POINT};
            use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetWindowThreadProcessId, IsIconic, IsWindow, WindowFromPoint, GA_ROOT};
            unsafe {
                let root = HWND(self.target.root as _);
                if !IsWindow(root).as_bool() || IsIconic(root).as_bool() {
                    return true;
                }
                let h = WindowFromPoint(POINT { x: self.target.x, y: self.target.y });
                if h.is_invalid() {
                    return true;
                }
                let mut pid = 0u32;
                GetWindowThreadProcessId(h, Some(&mut pid));
                if pid == std::process::id() {
                    return false;
                }
                GetAncestor(h, GA_ROOT) != root
            }
        }

        fn wait(&mut self, ms: u64) {
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        fn report(&mut self, p: &Progress) {
            (self.report)(p);
        }

        #[cfg(windows)]
        fn esc(&mut self) -> bool {
            use windows::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE, WM_HOTKEY};
            if !self.esc {
                return false;
            }
            let mut msg = MSG::default();
            let mut hit = false;
            unsafe {
                while PeekMessageW(&mut msg, None, WM_HOTKEY, WM_HOTKEY, PM_REMOVE).as_bool() {
                    hit |= msg.wParam.0 as i32 == ESC_ID;
                }
            }
            hit
        }
    }

    /// Runs one scrolling capture of `area` (desktop px) on `target` until it
    /// ends. None: cancelled. Else why it ended, the PNG and its height.
    pub(crate) fn run(area: MonRect, target: Target, ctl: &Ctl, report: impl FnMut(&Progress)) -> Result<Option<(End, Vec<u8>, usize)>, String> {
        let (w, h) = (area.w as usize, area.h as usize);
        // Esc stops it (kept), from anywhere, only while it runs.
        #[cfg(windows)]
        let esc = unsafe {
            use windows::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, MOD_NOREPEAT};
            RegisterHotKey(None, ESC_ID, MOD_NOREPEAT, 0x1B).is_ok()
        };
        #[cfg(not(windows))]
        let esc = false;
        struct Unreg(bool);
        impl Drop for Unreg {
            fn drop(&mut self) {
                #[cfg(windows)]
                if self.0 {
                    unsafe {
                        let _ = windows::Win32::UI::Input::KeyboardAndMouse::UnregisterHotKey(None, ESC_ID);
                    }
                }
            }
        }
        let _unreg = Unreg(esc);
        if !esc {
            log::info!("[snip] scrolling capture: Esc is taken by another app; the bar's Stop works");
        }
        let rows = TempRows::new(w).map_err(|e| format!("no room for the picture in the temp folder: {e}"))?;
        let mut stitch = Stitch::new(w, h, rows);
        let mut desk = Desk { area, target: &target, report, esc };
        let end = drive(&mut desk, &mut stitch, ctl).map_err(|e| format!("could not write the picture: {e}"))?;
        if end == End::Cancelled {
            return Ok(None);
        }
        let (mut rows, height) = stitch.finish().map_err(|e| format!("could not write the picture: {e}"))?;
        let png = rows.png(height).map_err(|e| format!("could not make the picture: {e}"))?;
        // `rows` drops here: its temp file is removed.
        Ok(Some((end, png, height)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A made-up page `w` wide and `ph` tall: text-like rows of varying
    /// marks, blank gaps, and a few rows that repeat (list separators).
    fn page(w: usize, ph: usize, seed: u32) -> Vec<u8> {
        let mut px = vec![255u8; w * ph * 4];
        let mut s = seed;
        let mut rnd = || {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            s
        };
        let mut y = 0;
        while y < ph {
            let kind = rnd() % 5;
            let lines = 6 + (rnd() % 10) as usize;
            for dy in 0..lines.min(ph - y) {
                let row = y + dy;
                for x in 0..w {
                    let i = (row * w + x) * 4;
                    let v = match kind {
                        // A blank gap.
                        0 => 255,
                        // A separator line (repeats down the page).
                        1 if dy == 0 => 200,
                        1 => 255,
                        // Text: marks that differ per row and column.
                        _ => {
                            if (x as u32).wrapping_mul(2654435761).wrapping_add(row as u32 * 40503) % 7 < 2 {
                                (rnd() % 120) as u8
                            } else {
                                250
                            }
                        }
                    };
                    px[i] = v;
                    px[i + 1] = v;
                    px[i + 2] = v;
                    px[i + 3] = 255;
                }
            }
            y += lines;
        }
        px
    }

    /// A window over the page: `vh` rows from `at`, with a sticky header and
    /// footer of their own and a scroll bar whose thumb follows the place.
    struct Fake {
        w: usize,
        vh: usize,
        page: Vec<u8>,
        ph: usize,
        at: usize,
        header: usize,
        footer: usize,
        px_per_turn: usize,
        lines_only: bool,
        moves: bool,
        reports: Vec<Progress>,
        stop_after: Option<usize>,
        grabs: usize,
        /// A header row that changes on every picture (a clock).
        clock: bool,
        /// A spinner in the page's last rows that changes on every picture.
        spinner: bool,
    }

    impl Fake {
        fn new(w: usize, vh: usize, ph: usize, header: usize, footer: usize) -> Self {
            Self { w, vh, page: page(w, ph, 7), ph, at: 0, header, footer, px_per_turn: 53, lines_only: false, moves: true, reports: Vec::new(), stop_after: None, grabs: 0, clock: false, spinner: false }
        }
        /// The content rows a viewport shows (between header and footer).
        fn body(&self) -> usize {
            self.vh - self.header - self.footer
        }
        fn max_at(&self) -> usize {
            self.ph - self.body()
        }
        fn view(&self) -> Vec<u8> {
            let (w, vh) = (self.w, self.vh);
            let mut px = vec![0u8; w * vh * 4];
            for y in 0..vh {
                for x in 0..w {
                    let i = (y * w + x) * 4;
                    let v: u8 = if self.clock && y == 4 && y < self.header {
                        if (x + self.grabs * 7) % 23 < 6 { 210 } else { 40 }
                    } else if self.spinner && y >= vh - self.footer - 6 && y < vh - self.footer && self.at == self.max_at() {
                        if (x + self.grabs * 5) % 19 < 5 { 20 } else { 250 }
                    } else if y < self.header {
                        // A dark header with a logo.
                        if x % 37 < 9 && y % 5 < 3 { 230 } else { 40 }
                    } else if y >= vh - self.footer {
                        if x % 23 < 4 { 220 } else { 60 }
                    } else {
                        let pr = self.at + y - self.header;
                        self.page[(pr * w + x) * 4]
                    };
                    px[i] = v;
                    px[i + 1] = v;
                    px[i + 2] = v;
                    px[i + 3] = 255;
                }
                // The scroll bar: 14 px on the right, its thumb where the place is.
                let thumb = self.header + (self.at * self.body()) / self.ph;
                for x in w - 14..w {
                    let i = (y * w + x) * 4;
                    let v = if y >= thumb && y < thumb + 30 { 120 } else { 235 };
                    px[i] = v;
                    px[i + 1] = v;
                    px[i + 2] = v;
                }
            }
            px
        }
        fn clone_shape(&self) -> Fake {
            Fake { page: self.page.clone(), reports: Vec::new(), ..*self }
        }
    }

    impl World for Fake {
        fn grab(&mut self) -> Option<Vec<u8>> {
            self.grabs += 1;
            Some(self.view())
        }
        fn scroll(&mut self, method: Method, turns: i32) -> bool {
            if !self.moves || (self.lines_only && method == Method::Wheel) {
                return true;
            }
            let step = if method == Method::Lines { 19 } else { self.px_per_turn } as i64 * turns as i64;
            self.at = (self.at as i64 + step).clamp(0, self.max_at() as i64) as usize;
            true
        }
        fn wait(&mut self, _ms: u64) {}
        fn report(&mut self, p: &Progress) {
            self.reports.push(p.clone());
        }
        fn esc(&mut self) -> bool {
            self.stop_after.is_some_and(|n| self.reports.len() >= n)
        }
    }

    /// The rows of `got` (w wide) equal the page's content, the scroll-bar
    /// strip left out; returns the content height found.
    fn check_whole(f: &Fake, got: &[u8], height: usize) {
        let w = f.w;
        let uw = w - 14;
        let expect_h = f.header + f.ph + f.footer;
        assert_eq!(height, expect_h, "the result is the header, the whole page and the footer, once each");
        let first = f.clone_shape().view();
        for y in 0..expect_h {
            let want: Vec<u8> = if y < f.header {
                first[y * w * 4..y * w * 4 + uw * 4].to_vec()
            } else if y < f.header + f.ph {
                let pr = y - f.header;
                f.page[pr * w * 4..pr * w * 4 + uw * 4].to_vec()
            } else {
                let fy = f.vh - f.footer + (y - f.header - f.ph);
                first[fy * w * 4..fy * w * 4 + uw * 4].to_vec()
            };
            assert_eq!(&got[y * w * 4..y * w * 4 + uw * 4], &want[..], "row {y} of {expect_h} is wrong (a seam, a gap or a repeat)");
        }
    }

    fn run(f: &mut Fake) -> (End, Vec<u8>, usize) {
        let mut st = Stitch::new(f.w, f.vh, Vec::new());
        let ctl = Ctl::default();
        let end = drive(f, &mut st, &ctl).unwrap();
        let (rows, h) = st.finish().unwrap();
        (end, rows, h)
    }

    #[test]
    fn a_long_page_comes_out_seamless_with_its_header_and_footer_once() {
        let mut f = Fake::new(320, 240, 2600, 30, 18);
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Bottom, "it stops by itself at the end of the page");
        check_whole(&f, &rows, h);
        // The step grew from one turn to about half the window.
        assert!(f.reports.len() < 40, "big steps, not one turn at a time: {} pictures", f.reports.len());
    }

    #[test]
    fn a_header_with_a_clock_comes_out_once() {
        let mut f = Fake::new(320, 240, 2200, 30, 0);
        f.clock = true;
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Bottom);
        assert_eq!(h, f.header + f.ph, "the header once, the page once");
        // The page rows are all there, in order (the header's clock row is the first picture's).
        let w = f.w;
        let uw = w - 14;
        for y in 0..f.ph {
            let at = (f.header + y) * w * 4;
            assert_eq!(&rows[at..at + uw * 4], &f.page[y * w * 4..y * w * 4 + uw * 4], "page row {y}");
        }
    }

    #[test]
    fn a_page_that_ends_with_something_moving_ends_at_the_bottom() {
        let mut f = Fake::new(320, 200, 1500, 0, 0);
        f.spinner = true;
        let (end, _rows, _h) = run(&mut f);
        assert_eq!(end, End::Bottom, "a spinner at the end is not a failed match");
    }

    #[test]
    fn a_dark_low_contrast_page_with_a_blank_top_lines_up() {
        let mut f = Fake::new(320, 200, 1600, 0, 0);
        let w = f.w;
        for (i, v) in f.page.iter_mut().enumerate() {
            if i % 4 == 3 {
                continue;
            }
            let row = i / 4 / w;
            *v = if row < 120 { 50 } else { 30 + (*v as u32 * 20 / 255) as u8 };
        }
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Bottom);
        check_whole(&f, &rows, h);
    }

    #[test]
    fn the_cap_follows_the_width() {
        assert_eq!(max_height(1000), MAX_HEIGHT);
        assert_eq!(max_height(3840), MAX_PIXELS / 3840);
    }

    #[test]
    fn no_sticky_parts_and_an_odd_step() {
        let mut f = Fake::new(301, 200, 1500, 0, 0);
        f.px_per_turn = 17;
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Bottom);
        check_whole(&f, &rows, h);
    }

    #[test]
    fn a_step_too_big_for_the_window_backs_up_and_goes_on_smaller() {
        // One turn scrolls more than the window shows: nothing overlaps.
        let mut f = Fake::new(320, 160, 1800, 20, 0);
        f.px_per_turn = 400;
        let (end, _rows, _h) = run(&mut f);
        // A single turn too far is lost (kept up to there), never glued wrong.
        assert_eq!(end, End::Lost);
    }

    #[test]
    fn a_window_that_ignores_the_wheel_uses_line_steps() {
        let mut f = Fake::new(320, 240, 1400, 24, 0);
        f.lines_only = true;
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Bottom);
        check_whole(&f, &rows, h);
    }

    #[test]
    fn a_window_that_never_scrolls_hands_over_to_the_user() {
        let mut f = Fake::new(320, 240, 1400, 24, 0);
        f.moves = false;
        f.stop_after = Some(6);
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Stopped);
        assert!(f.reports.iter().any(|p| p.manual && p.note.contains("Scroll the window with your mouse")));
        // Only the one picture: nothing was made up.
        assert_eq!(h, 240);
        assert_eq!(rows.len(), 320 * 240 * 4);
    }

    #[test]
    fn a_page_that_fits_is_one_picture() {
        // Nothing moves (as with an app that ignores scrolling): the user is
        // asked to scroll; Stop keeps the window as it is.
        let mut f = Fake::new(320, 240, 200, 20, 20);
        f.stop_after = Some(5);
        let (end, _rows, h) = run(&mut f);
        assert_eq!(end, End::Stopped);
        assert_eq!(h, 240, "nothing to scroll: the window as it is");
    }

    #[test]
    fn stopping_keeps_what_was_taken_and_cancel_is_told() {
        let mut f = Fake::new(320, 240, 5000, 30, 18);
        f.stop_after = Some(4);
        let (end, rows, h) = run(&mut f);
        assert_eq!(end, End::Stopped);
        assert!(h > 240 && h < 5000);
        assert_eq!(rows.len(), h * 320 * 4);
        let mut st = Stitch::new(320, 240, Vec::new());
        let ctl = Ctl::default();
        ctl.cancel.store(true, std::sync::atomic::Ordering::Release);
        assert_eq!(drive(&mut f, &mut st, &ctl).unwrap(), End::Cancelled);
    }

    #[test]
    fn by_hand_overlapping_pictures_add_and_a_jump_waits() {
        let f = Fake::new(320, 240, 3000, 30, 18);
        let mut st = Stitch::new(320, 240, Vec::new());
        let mut v = f.clone_shape();
        assert_eq!(st.push(&v.view()).unwrap(), Step::First);
        v.at = 120;
        assert!(matches!(st.push(&v.view()).unwrap(), Step::Added { dy: 120, .. }));
        // A jump with no overlap: refused, nothing added.
        let h = st.height();
        v.at = 900;
        assert_eq!(st.push(&v.view()).unwrap(), Step::NoMatch);
        assert_eq!(st.height(), h);
        // Back within reach: it goes on.
        v.at = 250;
        assert!(matches!(st.push(&v.view()).unwrap(), Step::Added { dy: 130, .. }));
        // Scrolled back up: no new rows.
        v.at = 200;
        let before = st.height();
        let s = st.push(&v.view()).unwrap();
        assert!(matches!(s, Step::NoMatch | Step::Added { added: 0, .. }), "{s:?}");
        assert_eq!(st.height(), before);
    }

    #[test]
    fn slightly_different_text_still_lines_up() {
        // Every second picture is a little brighter (text drawn a sub-pixel
        // apart, a hover): the offset is still found.
        let f = Fake::new(320, 240, 2000, 0, 0);
        let mut st = Stitch::new(320, 240, Vec::new());
        let mut v = f.clone_shape();
        st.push(&v.view()).unwrap();
        v.at = 100;
        let mut px = v.view();
        for p in px.chunks_exact_mut(4) {
            p[0] = p[0].saturating_add(3);
            p[1] = p[1].saturating_add(3);
            p[2] = p[2].saturating_add(3);
        }
        assert!(matches!(st.push(&px).unwrap(), Step::Added { dy: 100, .. }));
    }

    #[test]
    fn rows_on_disk_make_a_png_and_the_file_is_gone_after() {
        let w = 40;
        let mut t = TempRows::new(w).unwrap();
        let path = t.path.clone();
        let mut px = vec![0u8; w * 3 * 4];
        px[0] = 9; // blue of the first pixel
        px[2] = 200; // red
        t.put(&px).unwrap();
        let png = t.png(3).unwrap();
        let img = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(img.dimensions(), (40, 3));
        assert_eq!(img.get_pixel(0, 0).0, [200, 0, 9]);
        assert!(path.exists());
        drop(t);
        assert!(!path.exists(), "the temp rows are removed");
    }
}
