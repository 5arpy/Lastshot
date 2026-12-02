//! What quitting would end, beyond the core's own recording and replay.
//!
//! Generic: a module registers a check that returns a plain sentence while
//! it has something running that a quit would end ("A stream is live.
//! Quitting ends it."). Quit asks first when any check says something
//! (tray Quit, Settings › Quit), and the sentences are part of the question.

use parking_lot::Mutex;

type Check = fn() -> Option<String>;

static CHECKS: Mutex<Vec<Check>> = Mutex::new(Vec::new());

/// Work a window reports itself (a running export in a torn-out window): window label -> sentences.
/// Rust cannot see jobs, they live in the pages; without this a quit asked from the tray or the X
/// would not know that the only thing at risk is in another window.
static WINDOW_WORK: Mutex<Vec<(String, Vec<String>)>> = Mutex::new(Vec::new());

/// The tray tooltip: the state line the tray menu code sets, and a line about running jobs
/// ("Exporting 42%, 2 waiting") a page sets while it has any.
static TIP_BASE: Mutex<String> = Mutex::new(String::new());
static TIP_JOB: Mutex<Option<String>> = Mutex::new(None);
/// A line the save notice sets while saves wait for a game to end ("2 saved while you played").
static TIP_NOTE: Mutex<Option<String>> = Mutex::new(None);

/// The save notice's tooltip line (None: gone).
pub fn set_tip_note(app: &tauri::AppHandle, note: Option<String>) {
    *TIP_NOTE.lock() = note;
    apply_tip(app, None);
}

/// Sets the tooltip: `base` when given (the replay/recording state), plus the job line.
pub fn apply_tip(app: &tauri::AppHandle, base: Option<&str>) {
    if let Some(b) = base {
        *TIP_BASE.lock() = b.to_string();
    }
    let base = TIP_BASE.lock().clone();
    let job = TIP_JOB.lock().clone();
    let mut tip = match job {
        Some(j) if !j.is_empty() => format!("{base}
{j}"),
        _ => base,
    };
    if let Some(n) = TIP_NOTE.lock().clone() {
        tip = format!("{tip}
{n}");
    }
    if let Some(tray) = app.tray_by_id(crate::TRAY_ID) {
        let _ = tray.set_tooltip(Some(tip));
    }
}

/// The main page says what its jobs are doing (null: nothing), for the tray tooltip.
#[tauri::command]
pub fn set_tray_job(app: tauri::AppHandle, text: Option<String>) {
    *TIP_JOB.lock() = text.map(|t| t.chars().take(80).collect()).filter(|t: &String| !t.trim().is_empty());
    apply_tip(&app, None);
}

/// A page says what it has running ("An export is running. Quitting stops it."); empty = nothing.
#[tauri::command]
pub fn set_window_work(window: tauri::Window, reasons: Vec<String>) {
    set_work(window.label(), reasons);
}

fn set_work(label: &str, reasons: Vec<String>) {
    let mut w = WINDOW_WORK.lock();
    w.retain(|(l, _)| l != label);
    let reasons: Vec<String> = reasons.into_iter().map(|r| r.trim().to_string()).filter(|r| !r.is_empty()).take(4).collect();
    if !reasons.is_empty() {
        w.push((label.to_string(), reasons));
    }
}

/// A window is gone: what it reported goes with it (its jobs die with its page).
pub fn forget_window(label: &str) {
    set_work(label, Vec::new());
}

/// Adds a check (the same function twice counts once).
pub fn register(check: Check) {
    let mut c = CHECKS.lock();
    if !c.iter().any(|f| *f as usize == check as usize) {
        c.push(check);
    }
}

/// The sentences of every check that has something running now.
pub fn reasons() -> Vec<String> {
    let checks: Vec<Check> = CHECKS.lock().clone();
    let mut out: Vec<String> = checks.into_iter().filter_map(|f| f()).collect();
    let mut work: Vec<(String, Vec<String>)> = WINDOW_WORK.lock().clone();
    work.sort_by(|a, b| a.0.cmp(&b.0));
    for (_, rs) in work {
        for r in rs {
            if !out.contains(&r) {
                out.push(r);
            }
        }
    }
    out
}

/// For the quit question in the window (Settings › Quit, tray Quit).
#[tauri::command]
pub fn quit_reasons() -> Vec<String> {
    reasons()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live() -> Option<String> {
        Some("Something is live.".into())
    }

    #[test]
    fn a_check_counts_once_and_says_its_sentence() {
        register(live);
        register(live);
        assert_eq!(reasons().iter().filter(|s| s.as_str() == "Something is live.").count(), 1);
    }

    #[test]
    fn a_window_that_reports_work_makes_a_quit_ask_until_it_is_gone() {
        set_work("shell-test-1", vec!["An export is running. Quitting stops it.".into(), "  ".into()]);
        set_work("shell-test-2", vec!["An export is running. Quitting stops it.".into()]);
        assert_eq!(reasons().iter().filter(|s| s.as_str() == "An export is running. Quitting stops it.").count(), 1, "the same sentence is said once");
        forget_window("shell-test-1");
        assert!(reasons().iter().any(|s| s.contains("export")), "the other window still holds work");
        set_work("shell-test-2", Vec::new());
        assert!(!reasons().iter().any(|s| s.contains("export")));
    }
}
