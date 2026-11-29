//! Log files: one per start in `<data>\logs` (`lastshot-<date>-<time>.log`),
//! the newest 10 kept, each capped so a long session can't fill the disk.
//! Settings › App › Log shows the current one. Nothing leaves the PC.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Logs kept, the new one included.
pub const KEEP: usize = 10;
/// A log stops growing here (one line says so).
pub const CAP_BYTES: u64 = 20 * 1024 * 1024;

static CURRENT: OnceLock<PathBuf> = OnceLock::new();

pub fn dir() -> PathBuf {
    crate::paths::app_data_dir().join("logs")
}

/// The log files in `dir`, oldest first (their names sort by time).
pub fn list_in(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|r| {
            r.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("log")) && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("lastshot-")))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// Deletes the oldest logs so `keep` remain once a new one is added.
pub fn prune_in(dir: &Path, keep: usize) {
    let all = list_in(dir);
    let drop = all.len().saturating_sub(keep.saturating_sub(1));
    for p in &all[..drop] {
        let _ = std::fs::remove_file(p);
    }
}

/// After the cap, warnings and errors still get this much room, so a failure
/// late in a long session is never hidden by the limit.
pub const TAIL_BYTES: u64 = 2 * 1024 * 1024;

/// A file that stops taking lines at `cap` bytes (warnings and errors go on
/// for `TAIL_BYTES` more).
struct Capped {
    f: std::fs::File,
    n: u64,
    cap: u64,
    full: bool,
}

/// A warning or an error line ("[... WARN  target] ...").
fn is_problem(line: &[u8]) -> bool {
    let head = &line[..line.len().min(48)];
    head.windows(6).any(|w| w == b" WARN " || w == b" ERROR")
}

impl Write for Capped {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let len = buf.len() as u64;
        if self.n + len > self.cap {
            if !self.full {
                self.full = true;
                let _ = self.f.write_all(b"[log] this file reached its size limit; from here only warnings and errors are kept, and the next start writes a new one\n");
            }
            // Past the cap only warnings and errors are kept, line by line (a
            // record can come with a "repeated N times" line in front of it).
            for line in buf.split_inclusive(|&b| b == b'\n') {
                let n = line.len() as u64;
                if is_problem(line) && self.n + n <= self.cap + TAIL_BYTES {
                    self.n += n;
                    self.f.write_all(line)?;
                }
            }
            return Ok(buf.len());
        }
        self.n += len;
        self.f.write_all(buf)?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.f.flush()
    }
}

/// The line repeated back to back right now, and how often since it was written.
struct Repeat {
    key: String,
    n: u32,
    since: std::time::Instant,
}

/// One log line in: whether to write it, and the count of repeats to report
/// first. The same line again is not written; the next different line (or a
/// minute of repeats) says "the line above repeated N more times".
fn repeat_step(state: &mut Option<Repeat>, key: &str, now: std::time::Instant) -> (Option<u32>, bool) {
    if let Some(r) = state.as_mut().filter(|r| r.key == key) {
        r.n += 1;
        if now.duration_since(r.since) >= std::time::Duration::from_secs(60) {
            let n = std::mem::take(&mut r.n);
            r.since = now;
            return (Some(n), false);
        }
        return (None, false);
    }
    let before = state.as_ref().map(|r| r.n).filter(|n| *n > 0);
    *state = Some(Repeat { key: key.to_string(), n: 0, since: now });
    (before, true)
}

static REPEATS: parking_lot::Mutex<Option<Repeat>> = parking_lot::Mutex::new(None);

/// Sets up logging: a new file per start (debug builds also print to the
/// console). When the log folder can't be made it uses `%TEMP%\Lastshot\logs`
/// and says so in the first lines; with neither, the console only.
pub fn init() {
    let mut b = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info,lastshot=debug"));
    // The usual env_logger line, "[2026-11-28T20:15:03.123Z INFO  target] text",
    // with the time from chrono (env_logger's own timestamps pull in jiff).
    // A line repeated back to back is written once, then counted.
    b.format(|buf, r| {
        // One record, one line: an error's tag line ("\n[disk-full] ...") stays on it.
        let text = r.args().to_string().replace("\r\n", " ").replace('\n', " ");
        let key = format!("{} {} {text}", r.level(), r.target());
        // Never wait long on the counter: a panic logged while it is held
        // (the panic hook logs too) writes its line unfolded instead of hanging.
        let (repeated, write, level) = match REPEATS.try_lock_for(std::time::Duration::from_millis(50)) {
            Some(mut st) => {
                // The count line takes the level of the line it counts, so a
                // repeated warning's count survives the size cap with it.
                let level = st.as_ref().and_then(|p| p.key.split(' ').next()).unwrap_or("INFO").to_string();
                let (n, w) = repeat_step(&mut st, &key, std::time::Instant::now());
                (n, w, level)
            }
            None => (None, true, String::new()),
        };
        let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
        if let Some(n) = repeated {
            writeln!(buf, "[{ts} {level:<5} log] the line above repeated {n} more time{}", if n == 1 { "" } else { "s" })?;
        }
        if write {
            writeln!(buf, "[{ts} {:<5} {}] {text}", r.level(), r.target())?;
        }
        Ok(())
    });
    let mut moved: Option<(PathBuf, String)> = None;
    if !cfg!(debug_assertions) {
        let name = format!("lastshot-{}.log", chrono::Local::now().format("%Y%m%d-%H%M%S"));
        let open = |d: &Path| {
            std::fs::create_dir_all(d).and_then(|_| {
                prune_in(d, KEEP);
                std::fs::File::create(d.join(&name))
            })
        };
        let d = dir();
        let made = match open(&d) {
            Ok(f) => Some((d, f)),
            Err(e) => {
                let t = std::env::temp_dir().join("Lastshot").join("logs");
                let f = open(&t).ok();
                if f.is_some() {
                    moved = Some((d.clone(), e.to_string()));
                }
                f.map(|f| (t, f))
            }
        };
        if let Some((d, f)) = made {
            let _ = CURRENT.set(d.join(&name));
            b.target(env_logger::Target::Pipe(Box::new(Capped { f, n: 0, cap: CAP_BYTES, full: false })));
        }
    }
    b.init();
    if let Some((d, e)) = moved {
        log::warn!("[lastshot] the log folder {} could not be made ({e}); logging to %TEMP%\\Lastshot\\logs instead", d.display());
    }
    // A panic aborts the app (panic = "abort"): its place and thread go in
    // the log first, so a crash is never silent.
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let what = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        log::error!("[lastshot] panic on thread '{thread}' at {at}: {what}");
        log::logger().flush();
        default(info);
    }));
    log::info!("[lastshot] {} {} started", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogView {
    /// This start's log ("" when logging goes to the console).
    pub path: String,
    /// Its last part (at most `max_kb`).
    pub text: String,
    /// The start of the file was left out.
    pub cut: bool,
}

/// The end of a file, from a line start.
pub fn tail(path: &Path, max: u64) -> std::io::Result<(String, bool)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path)?;
    let len = f.metadata()?.len();
    let from = len.saturating_sub(max);
    f.seek(SeekFrom::Start(from))?;
    let mut buf = Vec::with_capacity((len - from) as usize);
    f.read_to_end(&mut buf)?;
    let mut s = String::from_utf8_lossy(&buf).into_owned();
    if from > 0 {
        if let Some(i) = s.find('\n') {
            s.drain(..=i);
        }
    }
    Ok((s, from > 0))
}

/// For the log viewer in Settings.
#[tauri::command]
pub fn log_view(max_kb: Option<u64>) -> Result<LogView, String> {
    let Some(p) = CURRENT.get() else {
        return Ok(LogView { path: String::new(), text: String::new(), cut: false });
    };
    let (text, cut) = tail(p, max_kb.unwrap_or(512).clamp(16, 4096) * 1024).map_err(|e| e.to_string())?;
    Ok(LogView { path: p.display().to_string(), text, cut })
}

/// Opens the logs folder in Explorer.
#[tauri::command]
pub fn open_log_folder() -> Result<(), String> {
    let d = dir();
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe").arg(&d).creation_flags(0x0800_0000).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-logs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn keeps_the_newest_ten_with_the_new_one() {
        let d = tmp("prune");
        for i in 0..12 {
            std::fs::write(d.join(format!("lastshot-20261117-1200{i:02}.log")), "x").unwrap();
        }
        std::fs::write(d.join("notes.txt"), "mine").unwrap();
        prune_in(&d, KEEP);
        let left = list_in(&d);
        assert_eq!(left.len(), KEEP - 1, "room for this start's log");
        assert!(left[0].ends_with("lastshot-20261117-120003.log"), "the oldest went first");
        assert!(d.join("notes.txt").exists(), "other files stay");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_cap_stops_a_runaway_log() {
        let d = tmp("cap");
        let p = d.join("lastshot-x.log");
        let mut c = Capped { f: std::fs::File::create(&p).unwrap(), n: 0, cap: 100, full: false };
        for _ in 0..50 {
            c.write_all(b"0123456789\n").unwrap();
        }
        // A late warning still gets in after the cap; plain lines do not.
        c.write_all(b"[2026-11-28T20:15:03.123Z WARN  lastshot] the drive stopped answering\n").unwrap();
        c.write_all(b"[2026-11-28T20:15:03.123Z INFO  lastshot] fine\n").unwrap();
        // A count line and a warning in one write: the warning is kept, the count is not.
        c.write_all(b"[2026-11-28T20:15:04.000Z INFO  log] the line above repeated 3 more times\n[2026-11-28T20:15:04.001Z ERROR lastshot] the encoder failed\n").unwrap();
        drop(c);
        let s = std::fs::read_to_string(&p).unwrap();
        assert!(s.len() < 500 && s.contains("size limit"), "{}", s.len());
        assert!(s.contains("the drive stopped answering") && !s.contains("] fine"), "{s}");
        assert!(s.contains("the encoder failed") && !s.contains("repeated 3"), "{s}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn repeated_lines_are_counted_not_written() {
        let t0 = std::time::Instant::now();
        let mut st = None;
        assert_eq!(repeat_step(&mut st, "WARN a mic gone", t0), (None, true));
        for _ in 0..9 {
            assert_eq!(repeat_step(&mut st, "WARN a mic gone", t0), (None, false));
        }
        // The next other line says how many were left out.
        assert_eq!(repeat_step(&mut st, "INFO b saved", t0), (Some(9), true));
        assert_eq!(repeat_step(&mut st, "INFO c other", t0), (None, true));
        // A line repeated for over a minute reports once a minute.
        assert_eq!(repeat_step(&mut st, "INFO c other", t0), (None, false));
        assert_eq!(repeat_step(&mut st, "INFO c other", t0 + std::time::Duration::from_secs(61)), (Some(2), false));
    }

    #[test]
    fn the_tail_starts_on_a_whole_line() {
        let d = tmp("tail");
        let p = d.join("lastshot-t.log");
        std::fs::write(&p, "first line\nsecond line\nthird line\n").unwrap();
        let (s, cut) = tail(&p, 15).unwrap();
        assert!(cut);
        assert_eq!(s, "third line\n");
        let (all, cut) = tail(&p, 1000).unwrap();
        assert!(!cut && all.starts_with("first"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
