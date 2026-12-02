//! Where a snip happens on a desktop of one or more monitors, and the
//! synthetic screen test copies snip instead of the real one.
//!
//! Everything here is plain geometry in physical desktop pixels, so the
//! multi-monitor rules are unit-tested over made-up layouts (never the real
//! screen).

use serde::{Deserialize, Serialize};

/// A monitor, a window or the snip area, physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl MonRect {
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }
    pub fn right(&self) -> i32 {
        self.x + self.w
    }
    pub fn bottom(&self) -> i32 {
        self.y + self.h
    }
    pub fn contains(&self, p: (i32, i32)) -> bool {
        p.0 >= self.x && p.0 < self.right() && p.1 >= self.y && p.1 < self.bottom()
    }
    /// Squared distance from a point to the rectangle (0 inside).
    pub fn dist2(&self, p: (i32, i32)) -> i64 {
        let dx = (self.x - p.0).max(0).max(p.0 - (self.right() - 1)) as i64;
        let dy = (self.y - p.1).max(0).max(p.1 - (self.bottom() - 1)) as i64;
        dx * dx + dy * dy
    }
    pub fn union(&self, o: &MonRect) -> MonRect {
        let x = self.x.min(o.x);
        let y = self.y.min(o.y);
        MonRect::new(x, y, self.right().max(o.right()) - x, self.bottom().max(o.bottom()) - y)
    }
    /// `self` lies inside `o`, give or take `tol` pixels.
    pub fn inside(&self, o: &MonRect, tol: i32) -> bool {
        self.x >= o.x - tol && self.y >= o.y - tol && self.right() <= o.right() + tol && self.bottom() <= o.bottom() + tol
    }
    pub fn intersect(&self, o: &MonRect) -> Option<MonRect> {
        let x = self.x.max(o.x);
        let y = self.y.max(o.y);
        let r = self.right().min(o.right());
        let b = self.bottom().min(o.bottom());
        (r > x && b > y).then(|| MonRect::new(x, y, r - x, b - y))
    }
    pub fn moved(&self, dx: i32, dy: i32) -> MonRect {
        MonRect::new(self.x + dx, self.y + dy, self.w, self.h)
    }
}

/// What a snip freezes: the area on the desktop, the monitors in it
/// (relative to the area's corner) and the one the cursor was on.
#[derive(Debug, Clone, PartialEq)]
pub struct SnipArea {
    pub area: MonRect,
    pub monitors: Vec<MonRect>,
    pub home: usize,
}

/// The monitor under the point, else the nearest one.
pub fn monitor_at(monitors: &[MonRect], p: (i32, i32)) -> Option<usize> {
    if let Some(i) = monitors.iter().position(|m| m.contains(p)) {
        return Some(i);
    }
    (0..monitors.len()).min_by_key(|&i| monitors[i].dist2(p))
}

/// The snip area for a scope (Settings › Screenshots › Screens):
/// "all" (default) = every monitor at once, "cursor" = the one under the
/// mouse, "monitor:<n>" = `chosen` (falls back to the mouse's monitor when
/// that monitor is gone).
pub fn snip_area(monitors: &[MonRect], scope: &str, cursor: (i32, i32), chosen: Option<MonRect>) -> Option<SnipArea> {
    let monitors: Vec<MonRect> = monitors.iter().copied().filter(|m| m.w > 0 && m.h > 0).collect();
    let home = monitor_at(&monitors, cursor)?;
    let one = |m: MonRect| SnipArea { area: m, monitors: vec![MonRect::new(0, 0, m.w, m.h)], home: 0 };
    if scope == "cursor" {
        return Some(one(monitors[home]));
    }
    // "auto": the screen a full-screen game is on (`chosen`), else the
    // mouse's.
    if scope.starts_with("monitor:") || scope == "auto" {
        return Some(one(chosen.unwrap_or(monitors[home])));
    }
    let area = monitors.iter().skip(1).fold(monitors[0], |a, m| a.union(m));
    Some(SnipArea { area, monitors: monitors.iter().map(|m| m.moved(-area.x, -area.y)).collect(), home })
}

/// An area recording's crop inside the recorded monitor, as fractions
/// (x, y, w, h). None = the whole monitor. Err when the box is not inside
/// that monitor (a recording covers one screen).
pub fn record_crop(region: MonRect, monitor: MonRect) -> Result<Option<[f32; 4]>, ()> {
    if region.w <= 0 || region.h <= 0 || monitor.w <= 0 || monitor.h <= 0 || !region.inside(&monitor, 2) {
        return Err(());
    }
    let r = region.intersect(&monitor).ok_or(())?;
    if r.w >= monitor.w - 2 && r.h >= monitor.h - 2 {
        return Ok(None);
    }
    let (mw, mh) = (monitor.w as f32, monitor.h as f32);
    Ok(Some([(r.x - monitor.x) as f32 / mw, (r.y - monitor.y) as f32 / mh, r.w as f32 / mw, r.h as f32 / mh]))
}

/// Where an area recording goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordPlan {
    /// Which of the screens it is on.
    pub screen: usize,
    /// The recorded pixels on the desktop: inside that screen, even sized.
    pub area: MonRect,
    /// The area is the whole screen.
    pub whole: bool,
}

/// Places a recording of `region` (desktop pixels) on one of `screens`.
/// None when the box is not inside one screen (a recording covers one).
/// Video needs even sizes: an odd side loses its last pixel.
pub fn record_plan(region: MonRect, screens: &[MonRect]) -> Option<RecordPlan> {
    if region.w <= 0 || region.h <= 0 {
        return None;
    }
    let screen = screens.iter().position(|m| m.w > 0 && m.h > 0 && region.inside(m, 2))?;
    let m = screens[screen];
    let r = region.intersect(&m)?;
    let whole = r.w >= m.w - 2 && r.h >= m.h - 2;
    let r = if whole { m } else { r };
    let area = MonRect::new(r.x, r.y, (r.w & !1).max(2), (r.h & !1).max(2));
    Some(RecordPlan { screen, area, whole })
}

// ---------------------------------------------------------------- test screen

/// A made-up desktop for test copies (`LASTSHOT_TEST_SCREEN`, JSON):
/// `{"monitors":[[0,0,1920,1080],[1920,-200,1280,1024]],"cursor":[100,100],
/// "windows":[{"x":..,"y":..,"w":..,"h":..,"title":".."}]}` in desktop px.
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct TestScreen {
    pub monitors: Vec<[i32; 4]>,
    pub cursor: [i32; 2],
    pub windows: Vec<TestWindow>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TestWindow {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub title: String,
}

impl Default for TestScreen {
    fn default() -> Self {
        Self { monitors: vec![[0, 0, 1920, 1080]], cursor: [960, 540], windows: Vec::new() }
    }
}

impl TestScreen {
    pub fn parse(json: Option<&str>) -> TestScreen {
        json.and_then(|j| serde_json::from_str::<TestScreen>(j).ok()).filter(|t| !t.monitors.is_empty()).unwrap_or_default()
    }
    pub fn rects(&self) -> Vec<MonRect> {
        self.monitors.iter().map(|m| MonRect::new(m[0], m[1], m[2], m[3])).collect()
    }
}

/// The colour of a test monitor's pixel: one hue per monitor, in 100-px
/// squares of two shades (so a test can tell where a picture came from).
/// Outside every monitor: black.
pub fn test_pixel(monitors: &[MonRect], p: (i32, i32)) -> [u8; 3] {
    const HUES: [[u8; 3]; 4] = [[200, 50, 50], [50, 170, 70], [60, 90, 210], [200, 160, 40]];
    match monitors.iter().position(|m| m.contains(p)) {
        None => [0, 0, 0],
        Some(i) => {
            let m = monitors[i];
            let c = HUES[i % HUES.len()];
            let dark = (((p.0 - m.x) / 100) + ((p.1 - m.y) / 100)) % 2 == 1;
            if dark {
                [c[0] / 5 * 4, c[1] / 5 * 4, c[2] / 5 * 4]
            } else {
                c
            }
        }
    }
}

/// Which edge of a screen holds the taskbar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    Top,
    Bottom,
    Left,
    Right,
}

/// The edge a taskbar rectangle sits on, on `mon` (visible or hidden away:
/// only its shape and middle count). None when it is not near the screen.
pub fn taskbar_edge(mon: MonRect, tray: MonRect) -> Option<Edge> {
    let c = (tray.x + tray.w / 2, tray.y + tray.h / 2);
    let reach = tray.w.min(tray.h).max(8) * 2;
    let near = MonRect::new(mon.x - reach, mon.y - reach, mon.w + 2 * reach, mon.h + 2 * reach);
    if !near.contains(c) {
        return None;
    }
    Some(if tray.w >= tray.h {
        if c.1 < mon.y + mon.h / 2 { Edge::Top } else { Edge::Bottom }
    } else if c.0 < mon.x + mon.w / 2 {
        Edge::Left
    } else {
        Edge::Right
    })
}

/// Where the live hub's window goes on the desktop (no full-screen app in
/// front). A window that covers its whole monitor and has the focus makes
/// Windows treat it as a full-screen app and hide the taskbar, so the hub
/// never does: it takes the work area (the taskbar stays visible and
/// clickable on any edge). With the taskbar hidden away (auto-hide, or none
/// on this screen) the work area is the whole screen, and the window then
/// leaves one pixel on the taskbar's edge (else the bottom): not
/// full-screen to Windows, and the edge still reveals an auto-hidden bar.
/// Pure and tested; over a game the hub keeps the whole screen.
pub fn live_hub_rect(mon: MonRect, work: Option<MonRect>, tray_edge: Option<Edge>) -> MonRect {
    if let Some(w) = work.filter(|w| *w != mon && w.w > 0 && w.h > 0) {
        return w;
    }
    match tray_edge.unwrap_or(Edge::Bottom) {
        Edge::Top => MonRect::new(mon.x, mon.y + 1, mon.w, mon.h - 1),
        Edge::Bottom => MonRect::new(mon.x, mon.y, mon.w, mon.h - 1),
        Edge::Left => MonRect::new(mon.x + 1, mon.y, mon.w - 1, mon.h),
        Edge::Right => MonRect::new(mon.x, mon.y, mon.w - 1, mon.h),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_live_hub_leaves_the_taskbar_on_every_edge() {
        let m = MonRect::new(0, 0, 1920, 1080);
        // Bottom, top, left and right taskbars: the work area.
        for w in [MonRect::new(0, 0, 1920, 1032), MonRect::new(0, 48, 1920, 1032), MonRect::new(60, 0, 1860, 1080), MonRect::new(0, 0, 1860, 1080)] {
            let r = live_hub_rect(m, Some(w), None);
            assert_eq!(r, w);
            assert!(r != m && r.w * r.h < m.w * m.h, "never as big as the screen");
        }
        // 150 % and a second monitor higher up: still its own work area.
        let m2 = MonRect::new(1920, -200, 2560, 1440);
        let w2 = MonRect::new(1920, -200, 2560, 1392);
        assert_eq!(live_hub_rect(m2, Some(w2), None), w2);
    }

    #[test]
    fn a_hidden_taskbar_still_leaves_one_pixel() {
        let m = MonRect::new(0, 0, 1920, 1080);
        // Work area = the screen: auto-hide or no taskbar here.
        assert_eq!(live_hub_rect(m, Some(m), Some(Edge::Left)), MonRect::new(1, 0, 1919, 1080));
        assert_eq!(live_hub_rect(m, Some(m), Some(Edge::Top)), MonRect::new(0, 1, 1920, 1079));
        assert_eq!(live_hub_rect(m, Some(m), Some(Edge::Right)), MonRect::new(0, 0, 1919, 1080));
        assert_eq!(live_hub_rect(m, Some(m), None), MonRect::new(0, 0, 1920, 1079));
        assert_eq!(live_hub_rect(m, None, None), MonRect::new(0, 0, 1920, 1079));
    }

    #[test]
    fn the_taskbar_edge_is_found_visible_or_hidden_away() {
        let m = MonRect::new(0, 0, 1920, 1080);
        assert_eq!(taskbar_edge(m, MonRect::new(0, 1032, 1920, 48)), Some(Edge::Bottom));
        assert_eq!(taskbar_edge(m, MonRect::new(0, 1078, 1920, 48)), Some(Edge::Bottom), "hidden: mostly off screen");
        assert_eq!(taskbar_edge(m, MonRect::new(0, 0, 1920, 48)), Some(Edge::Top));
        assert_eq!(taskbar_edge(m, MonRect::new(0, 0, 62, 1080)), Some(Edge::Left));
        assert_eq!(taskbar_edge(m, MonRect::new(1858, 0, 62, 1080)), Some(Edge::Right));
        // Another screen's taskbar is not this one's.
        assert_eq!(taskbar_edge(m, MonRect::new(1920, 1032, 1920, 48)), None);
    }

    // Left: 1920×1080 at 0,0 (primary). Right: 1280×1024 at 1920,-200 (higher up).
    const L: MonRect = MonRect::new(0, 0, 1920, 1080);
    const R: MonRect = MonRect::new(1920, -200, 1280, 1024);

    #[test]
    fn all_monitors_at_once_by_default() {
        let a = snip_area(&[L, R], "all", (100, 100), None).unwrap();
        assert_eq!(a.area, MonRect::new(0, -200, 3200, 1280));
        assert_eq!(a.monitors, vec![MonRect::new(0, 200, 1920, 1080), MonRect::new(1920, 0, 1280, 1024)]);
        assert_eq!(a.home, 0);
        // Unknown scopes are "all" too; the home follows the cursor.
        let b = snip_area(&[L, R], "", (2500, -100), None).unwrap();
        assert_eq!((b.area, b.home), (a.area, 1));
    }

    #[test]
    fn one_monitor_under_the_cursor_or_a_chosen_one() {
        let a = snip_area(&[L, R], "cursor", (2500, 0), None).unwrap();
        assert_eq!(a, SnipArea { area: R, monitors: vec![MonRect::new(0, 0, 1280, 1024)], home: 0 });
        // In the gap above the left monitor: the nearest one.
        assert_eq!(snip_area(&[L, R], "cursor", (100, -150), None).unwrap().area, L);
        let c = snip_area(&[L, R], "monitor:1", (100, 100), Some(R)).unwrap();
        assert_eq!(c.area, R);
        // The chosen monitor is gone: the cursor's.
        assert_eq!(snip_area(&[L, R], "monitor:3", (100, 100), None).unwrap().area, L);
        assert!(snip_area(&[], "all", (0, 0), None).is_none());
    }

    #[test]
    fn auto_takes_the_games_screen_else_the_mouses() {
        // A full-screen game on the right screen, the mouse on the left one.
        let g = snip_area(&[L, R], "auto", (100, 100), Some(R)).unwrap();
        assert_eq!(g, SnipArea { area: R, monitors: vec![MonRect::new(0, 0, 1280, 1024)], home: 0 });
        // No game: the mouse's screen only, never all of them.
        assert_eq!(snip_area(&[L, R], "auto", (2500, 0), None).unwrap().area, R);
        assert_eq!(snip_area(&[L, R], "auto", (100, 100), None).unwrap().area, L);
    }

    #[test]
    fn monitors_left_of_and_above_the_primary() {
        // Negative coordinates: the area starts at the top-left-most corner.
        let left = MonRect::new(-2560, -360, 2560, 1440);
        let a = snip_area(&[L, left], "all", (-100, 0), None).unwrap();
        assert_eq!(a.area, MonRect::new(-2560, -360, 4480, 1440));
        assert_eq!(a.monitors[0], MonRect::new(2560, 360, 1920, 1080));
        assert_eq!(a.home, 1);
    }

    #[test]
    fn an_area_recording_stays_on_one_screen() {
        assert_eq!(record_crop(MonRect::new(1920, -200, 1280, 1024), R), Ok(None));
        let c = record_crop(MonRect::new(2240, 56, 640, 512), R).unwrap().unwrap();
        assert!((c[0] - 0.25).abs() < 1e-6 && (c[1] - 0.25).abs() < 1e-6 && (c[2] - 0.5).abs() < 1e-6 && (c[3] - 0.5).abs() < 1e-6);
        // Across the seam, or on the other screen: no.
        assert_eq!(record_crop(MonRect::new(1800, 0, 400, 300), R), Err(()));
        assert_eq!(record_crop(MonRect::new(100, 100, 400, 300), R), Err(()));
        // A pixel or two over the edge is still this screen.
        assert_eq!(record_crop(MonRect::new(1919, -200, 1282, 1024), R), Ok(None));
    }

    #[test]
    fn a_recording_is_placed_on_the_screen_it_is_drawn_on() {
        // On the second screen, odd sized: it stays there and gets even.
        let p = record_plan(MonRect::new(2240, 56, 641, 513), &[L, R]).unwrap();
        assert_eq!(p, RecordPlan { screen: 1, area: MonRect::new(2240, 56, 640, 512), whole: false });
        // A pixel or two over the edge is still this screen, and the whole of it.
        let p = record_plan(MonRect::new(-1, -1, 1922, 1081), &[L, R]).unwrap();
        assert_eq!(p, RecordPlan { screen: 0, area: L, whole: true });
        // Across the seam: no.
        assert_eq!(record_plan(MonRect::new(1800, 0, 400, 300), &[L, R]), None);
        assert_eq!(record_plan(MonRect::new(10, 10, 0, 5), &[L]), None);
    }

    #[test]
    fn the_test_screen_is_made_up_and_tells_monitors_apart() {
        let t = TestScreen::parse(Some(r#"{"monitors":[[0,0,1920,1080],[1920,-200,1280,1024]],"cursor":[2000,0]}"#));
        assert_eq!(t.rects(), vec![L, R]);
        assert_eq!(TestScreen::parse(Some("not json")).rects(), vec![L]);
        assert_eq!(TestScreen::parse(None).cursor, [960, 540]);
        let m = t.rects();
        assert_eq!(test_pixel(&m, (10, 10)), [200, 50, 50]);
        assert_eq!(test_pixel(&m, (150, 10)), [160, 40, 40]);
        assert_eq!(test_pixel(&m, (1930, -190)), [50, 170, 70]);
        assert_eq!(test_pixel(&m, (1930, -250)), [0, 0, 0]);
    }
}
