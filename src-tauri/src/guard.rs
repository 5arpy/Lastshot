//! Resource guard (on by default): Lastshot watches RAM, video memory, GPU,
//! CPU and the recording drive, and says so before the PC runs out.
//!
//! - **Warn** near 90% (RAM, video memory) or low space (drive): one line with
//!   the cause, in the app and as one Windows notification per resource every
//!   15 minutes. CPU and GPU only warn after 15 s above 90%, never act.
//! - **Critical** near 98% (RAM, video memory, a nearly full drive): first
//!   Lastshot's own optional work waits (thumbnails, waveforms), then, if it
//!   stays critical for another few seconds, a running screen recording is
//!   saved and stopped cleanly (the replay buffer keeps running).
//!
//! The readings are cheap (a few system calls every 3 s, the GPU counters
//! every 6 s) and nothing is sent anywhere. `LASTSHOT_GUARD_WARN` /
//! `LASTSHOT_GUARD_CRIT` lower the percentages for tests.

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

pub const EVT_GUARD: &str = "lastshot://guard";

/// 0 = fine, 1 = warning, 2 = critical. Read by work that can wait.
static LEVEL: AtomicU8 = AtomicU8::new(0);
static STATUS: Mutex<Status> = Mutex::new(Status::empty());

/// True while the PC is critically short of something: optional work waits.
pub fn pressed() -> bool {
    LEVEL.load(Ordering::Relaxed) >= 2
}

/// Optional background work (thumbnails, waveforms) calls this before it
/// starts: it waits up to `max` while the PC is critical, then goes on.
pub fn wait_if_pressed(max: Duration) {
    let t0 = std::time::Instant::now();
    while pressed() && t0.elapsed() < max {
        std::thread::sleep(Duration::from_millis(250));
    }
}

// ------------------------------------------------- keep the replay on

/// The user wants the instant replay on (set when it is armed, cleared when
/// they turn it off or quit). If the engine is not running while this is set
/// (start-up before the display or encoder was ready, a capture failure), the
/// supervisor starts it again.
static WANTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The supervisor tried five times and stopped (cleared when the user turns
/// the replay on or off, or it runs again).
static GAVE_UP: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn want_replay(on: bool) {
    WANTED.store(on, Ordering::Release);
    GAVE_UP.store(false, Ordering::Release);
}

/// The user wants the replay on (for the one replay status, `replay_status`).
pub fn replay_wanted() -> bool {
    WANTED.load(Ordering::Acquire)
}

pub fn replay_gave_up() -> bool {
    GAVE_UP.load(Ordering::Acquire)
}

#[derive(Default)]
pub struct Sup {
    down_since: Option<f64>,
    up_since: Option<f64>,
    attempts: u32,
    next_try: f64,
    gave_up: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Nothing,
    /// Try to start again (the number of this attempt).
    Retry(u32),
    GiveUp,
}

/// Seconds to wait after try 1 to 5 before the next one (or before giving up).
const RETRY_WAIT: [f64; 5] = [15.0, 60.0, 120.0, 300.0, 300.0];
/// A stop that is part of a settings change or a restart is over in a couple
/// of seconds: only a longer gap counts as down.
const GRACE: f64 = 6.0;

impl Sup {
    pub fn step(&mut self, down: bool, now: f64) -> Step {
        if !down {
            self.down_since = None;
            let up = *self.up_since.get_or_insert(now);
            if now - up >= 30.0 {
                self.attempts = 0;
                self.gave_up = false;
            }
            return Step::Nothing;
        }
        self.up_since = None;
        let since = *self.down_since.get_or_insert(now);
        if now - since < GRACE || now < self.next_try {
            return Step::Nothing;
        }
        if self.attempts as usize > RETRY_WAIT.len() {
            return Step::Nothing;
        }
        if self.attempts as usize == RETRY_WAIT.len() {
            // Five tries did not work.
            self.attempts += 1;
            self.gave_up = true;
            return Step::GiveUp;
        }
        self.next_try = now + RETRY_WAIT[self.attempts as usize];
        self.attempts += 1;
        Step::Retry(self.attempts)
    }
}

fn supervise(app: &AppHandle, now: f64, sup: &mut Sup, toasted: &mut bool) {
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
    let engine = &state.engine;
    let wanted = WANTED.load(Ordering::Acquire);
    let st_err = matches!(engine.stats().state, crate::media::recorder::EngineState::Error);
    // An engine in Error that still retries on its own backoff is left to it
    // (one retry owner, round 2).
    let down = wanted && engine.recording_status().is_none() && (!engine.is_running() || (st_err && !engine.retrying()));
    if !down && engine.is_running() {
        GAVE_UP.store(false, Ordering::Release);
    }
    if wanted && !down && *toasted && engine.is_running() && !st_err {
        *toasted = false;
        toast(app, "Lastshot", "Instant replay is running again.");
    }
    match sup.step(down, now) {
        Step::Nothing => {}
        Step::Retry(n) => {
            log::warn!("[lastshot] the instant replay is not running; starting it again (try {n})");
            let h = app.clone();
            let first = n == 1;
            let why = engine.stats().last_error;
            if first {
                *toasted = true;
                let line = match &why {
                    Some(w) => crate::errors::reword(w, |w| format!("Instant replay is not running: {w} Lastshot keeps trying.")),
                    None => "Instant replay is not running. Lastshot keeps trying.".to_string(),
                };
                toast(app, "Lastshot", &line);
            }
            std::thread::spawn(move || {
                let state = h.state::<crate::commands::AppState>();
                // Busy (a recording being finished): the next try comes on
                // the schedule, this thread does not wait for ever.
                let Some(_g) = crate::recording::BUSY.try_lock_for(crate::recording::BUSY_WAIT) else {
                    log::warn!("[lastshot] the recorder is busy; the instant replay is started on the next try");
                    return;
                };
                if !WANTED.load(Ordering::Acquire) {
                    return;
                }
                let cfg = state.settings.read().to_recorder_config();
                // Keeps whatever the replay still held before it went down.
                match state.engine.restart(cfg) {
                    Ok(stats) => {
                        log::info!("[lastshot] the instant replay is running again");
                        let _ = h.emit(crate::commands::EVT_BUFFER_STATE, stats);
                    }
                    Err(e) => log::warn!("[lastshot] starting the instant replay again failed: {e}"),
                }
            });
        }
        Step::GiveUp => {
            log::error!("[lastshot] the instant replay could not be started again after 5 tries");
            GAVE_UP.store(true, Ordering::Release);
            // What a failed restart kept in memory goes now (it is minutes old),
            // and an engine still running in Error stops too: the status says
            // "stopped" and the toggle starts it again (review, replay_status).
            // `down` above means no recording runs.
            if engine.holds_history() || engine.is_running() {
                engine.stop();
            }
            toast(app, "Lastshot", "Instant replay could not start. Open Lastshot to see why, or turn it on again there.");
        }
    }
}

// ------------------------------------------------------------ readings

#[derive(Debug, Clone, Copy, Default)]
pub struct Sample {
    pub ram_pct: f32,
    pub ram_total: u64,
    pub ram_avail: u64,
    pub cpu_pct: f32,
    pub own_cpu_pct: f32,
    pub own_ram: u64,
    /// Free bytes on the recording drive.
    pub disk_free: Option<u64>,
    pub vram_pct: Option<f32>,
    pub gpu_pct: Option<f32>,
    /// Video memory Lastshot itself holds.
    pub own_vram: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Res {
    Ram,
    Vram,
    Gpu,
    Cpu,
    Disk,
}

impl Res {
    const ALL: [Res; 5] = [Res::Ram, Res::Vram, Res::Gpu, Res::Cpu, Res::Disk];
    fn idx(self) -> usize {
        self as usize
    }
    /// Seconds above the limit before it counts: RAM, video memory and the
    /// drive are the ones that crash things; CPU and GPU are only noted when
    /// they stay high.
    fn sustain(self) -> f64 {
        match self {
            Res::Cpu | Res::Gpu => 15.0,
            _ => 6.0,
        }
    }
    fn acts(self) -> bool {
        matches!(self, Res::Ram | Res::Vram | Res::Disk)
    }
}

const GB: u64 = 1_000_000_000;

/// The reading of `r` as a level input: percent for most, "how close to the
/// limit" in percent for the drive (100 at the reserve).
fn value(r: Res, s: &Sample, reserve: u64) -> Option<f32> {
    match r {
        Res::Ram => Some(s.ram_pct),
        Res::Vram => s.vram_pct,
        Res::Gpu => s.gpu_pct,
        Res::Cpu => Some(s.cpu_pct),
        Res::Disk => {
            // Warn 4 GB above what Lastshot keeps free (the recording stops
            // there by itself), critical 0.5 GB above it.
            let base = reserve.max(GB);
            let free = s.disk_free?;
            let (warn, crit) = (base + 4 * GB, base + GB / 2);
            Some(if free <= crit {
                99.0
            } else if free <= warn {
                91.0
            } else {
                0.0
            })
        }
    }
}

// ------------------------------------------------------------ the rules

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// A resource went above its warning limit (or critical).
    Raised(Res, u8),
    /// Back to fine.
    Cleared(Res),
    /// Still critical a while later: save and stop recordings.
    StopRecording(Res),
}

#[derive(Default, Clone, Copy)]
struct Track {
    level: u8,
    over_since: Option<f64>,
    crit_since: Option<f64>,
    stopped: bool,
}

pub struct Rules {
    t: [Track; 5],
    warn: f32,
    crit: f32,
}

/// Seconds a critical reading must last before a recording is stopped.
const STOP_AFTER: f64 = 12.0;

impl Rules {
    pub fn new(warn: f32, crit: f32) -> Self {
        Rules { t: [Track::default(); 5], warn, crit }
    }

    /// One reading at time `now` (seconds). Returns what changed.
    pub fn step(&mut self, s: &Sample, now: f64, reserve: u64) -> Vec<Event> {
        let mut out = Vec::new();
        for r in Res::ALL {
            let Some(v) = value(r, s, reserve) else { continue };
            let t = &mut self.t[r.idx()];
            // Back under the limit with a margin, so it does not flicker.
            let want = if v >= self.crit {
                2
            } else if v >= self.warn {
                1
            } else if v < self.warn - 5.0 {
                0
            } else {
                t.level.min(1)
            };
            if want == 0 {
                t.over_since = None;
                t.crit_since = None;
                t.stopped = false;
                if t.level > 0 {
                    t.level = 0;
                    out.push(Event::Cleared(r));
                }
                continue;
            }
            let since = *t.over_since.get_or_insert(now);
            if now - since < r.sustain() {
                continue;
            }
            if want > t.level {
                t.level = want;
                out.push(Event::Raised(r, want));
            } else if want < t.level {
                t.level = want;
                t.crit_since = None;
            }
            if want == 2 {
                let cs = *t.crit_since.get_or_insert(now);
                if r.acts() && !t.stopped && now - cs >= STOP_AFTER {
                    t.stopped = true;
                    out.push(Event::StopRecording(r));
                }
            } else {
                t.crit_since = None;
            }
        }
        out
    }

    /// The worst level of any resource (what optional work looks at).
    pub fn worst(&self) -> u8 {
        self.t.iter().map(|t| t.level).max().unwrap_or(0)
    }

    pub fn level(&self, r: Res) -> u8 {
        self.t[r.idx()].level
    }
}

// ------------------------------------------------------------ protect (L-06)

/// What the guard's steps look at, every reading.
#[derive(Debug, Clone, Copy, Default)]
pub struct ProtectIn {
    /// "Protect" is chosen (not "warn only").
    pub on: bool,
    /// The replay runs (nothing to turn down otherwise).
    pub replay: bool,
    /// A screen recording runs: it shares the encoder, so its quality is
    /// never changed behind the user's back; the steps are undone.
    pub recording: bool,
    pub cpu: f32,
    /// Lastshot's own share of the CPU: turning the replay down only pays
    /// when it is part of the load.
    pub own_cpu: f32,
    /// Free memory is below the floor Lastshot keeps (`ring_budget`).
    pub ram_short: bool,
}

/// The guard acts in steps (L-06): 1 = the replay at half its frame rate,
/// 2 = and at 60% of its bitrate, 3 = the replay paused. A step is taken
/// after 15 s of pressure, the next one after 15 s more; each is undone,
/// last first, after 30 s of calm. Every step is free for the game: frames
/// are skipped, the running encoder takes a new bitrate, a pause stops
/// feeding the encoder (nothing is opened again).
///
/// Pressure is the CPU above 90% with Lastshot using at least 3% of it (a
/// game that keeps the CPU busy alone is not helped by turning the replay
/// down), or free memory below the floor (only up to step 2: a pause frees
/// no memory). A busy GPU alone never acts: games keep it near 100%.
/// Calm is the CPU below 85% with memory fine; in between a step holds,
/// and after 5 minutes held without pressure one step is tried back.
#[derive(Debug, Default)]
pub struct Protect {
    level: u8,
    press_since: Option<f64>,
    calm_since: Option<f64>,
    /// Held (neither pressed nor calm) since: a step is tried back after
    /// PROTECT_HOLD_MAX, so a CPU that stays at 85-90% does not keep the
    /// replay turned down forever.
    hold_since: Option<f64>,
}

const PROTECT_PRESS: f64 = 15.0;
const PROTECT_CALM: f64 = 30.0;
/// The CPU is pressed at or above this (with Lastshot part of the load) ...
const PROTECT_CPU_PRESS: f32 = 90.0;
/// ... and calm below this (round 2: was 80, so 80-90 % held forever).
const PROTECT_CPU_CALM: f32 = 85.0;
/// Held this long: one step back on trial (pressure takes it again in 15 s).
const PROTECT_HOLD_MAX: f64 = 300.0;

impl Protect {
    pub fn level(&self) -> u8 {
        self.level
    }

    /// One reading at `now` (seconds). Returns the new step when it changed.
    pub fn step(&mut self, i: &ProtectIn, now: f64) -> Option<u8> {
        if !i.on || !i.replay || i.recording {
            self.press_since = None;
            self.calm_since = None;
            self.hold_since = None;
            if self.level > 0 {
                self.level = 0;
                return Some(0);
            }
            return None;
        }
        let cpu_press = i.cpu >= PROTECT_CPU_PRESS && i.own_cpu >= 3.0;
        let top = if cpu_press {
            3
        } else if i.ram_short {
            2
        } else {
            0
        };
        if top > self.level {
            self.calm_since = None;
            self.hold_since = None;
            let since = *self.press_since.get_or_insert(now);
            if now - since >= PROTECT_PRESS {
                self.level += 1;
                self.press_since = Some(now);
                return Some(self.level);
            }
            return None;
        }
        self.press_since = None;
        if self.level == 0 {
            self.calm_since = None;
            self.hold_since = None;
            return None;
        }
        let calm = i.cpu < PROTECT_CPU_CALM && !i.ram_short;
        if calm {
            self.hold_since = None;
            let since = *self.calm_since.get_or_insert(now);
            if now - since >= PROTECT_CALM {
                self.level -= 1;
                self.calm_since = Some(now);
                return Some(self.level);
            }
            return None;
        }
        self.calm_since = None;
        if top >= self.level {
            // Still pressed at this step: it holds.
            self.hold_since = None;
            return None;
        }
        // Not calm, but no longer pressed at this step either: after a while
        // one step is tried back.
        let since = *self.hold_since.get_or_insert(now);
        if now - since >= PROTECT_HOLD_MAX {
            self.level -= 1;
            self.hold_since = Some(now);
            return Some(self.level);
        }
        None
    }
}

/// One line with the cause for a resource (the part people act on).
pub fn cause_line(r: Res, s: &Sample, top: Option<&(String, u64)>, reserve: u64) -> String {
    let gb = |b: u64| format!("{:.1} GB", b as f64 / GB as f64);
    match r {
        Res::Ram => {
            let mut l = format!("Memory is {:.0}% full ({} free).", s.ram_pct, gb(s.ram_avail));
            if let Some((n, b)) = top {
                l += &format!(" Biggest: {n} {}.", gb(*b));
            }
            l += &format!(" Lastshot uses {}.", gb(s.own_ram));
            l
        }
        // B-15: nothing is moved; the replay has always lived in normal
        // memory, so the line says what Lastshot itself holds there.
        Res::Vram => match s.own_vram {
            Some(b) => format!(
                "Video memory is {:.0}% full, held by the game and other apps; Lastshot uses {:.0} MB of it (its replay is in normal memory).",
                s.vram_pct.unwrap_or(0.0),
                b as f64 / 1_048_576.0
            ),
            None => format!(
                "Video memory is {:.0}% full, held by the game and other apps (Lastshot's replay is in normal memory, not video memory).",
                s.vram_pct.unwrap_or(0.0)
            ),
        },
        Res::Gpu => format!("The graphics card has been at {:.0}% for a while.", s.gpu_pct.unwrap_or(0.0)),
        Res::Cpu => format!("The processor has been at {:.0}% for a while (Lastshot uses {:.0}%).", s.cpu_pct, s.own_cpu_pct),
        Res::Disk => format!(
            "The recording drive has {} free (Lastshot keeps {} free).",
            gb(s.disk_free.unwrap_or(0)),
            gb(reserve.max(GB))
        ),
    }
}

// ------------------------------------------------------------ status

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub on: bool,
    /// 0 fine, 1 warning, 2 critical.
    pub level: u8,
    /// One line per resource that is not fine.
    pub lines: Vec<String>,
    pub ram_pct: f32,
    pub cpu_pct: f32,
    pub gpu_pct: Option<f32>,
    pub vram_pct: Option<f32>,
    pub disk_free_gb: Option<f32>,
    /// What the guard did last ("Stopped the recording at 12:03 ...").
    pub last_action: Option<String>,
}

impl Status {
    const fn empty() -> Self {
        Status {
            on: false,
            level: 0,
            lines: Vec::new(),
            ram_pct: 0.0,
            cpu_pct: 0.0,
            gpu_pct: None,
            vram_pct: None,
            disk_free_gb: None,
            last_action: None,
        }
    }
}

/// Settings > App > Recorder health: how the last stop of each part went and
/// whether a thread is still stuck.
#[tauri::command]
pub fn recorder_health(state: tauri::State<'_, crate::commands::AppState>) -> serde_json::Value {
    serde_json::json!({
        "lastStop": crate::media::recorder::last_stop(),
        "stuckNow": state.engine.stalled_now(),
        "now": chrono::Utc::now().timestamp(),
    })
}

#[tauri::command]
pub fn resource_guard_status() -> Status {
    STATUS.lock().clone()
}

// ------------------------------------------------------------ the loop

/// Starts the guard thread (not in test copies unless `LASTSHOT_TEST_GUARD`
/// is set). Stops reading while the setting is off.
pub fn start(app: &AppHandle) {
    if crate::startup::is_test_instance() && std::env::var_os("LASTSHOT_TEST_GUARD").is_none() {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("lastshot-guard".into()).spawn(move || run(app));
}

fn env_pct(name: &str, default: f32) -> f32 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn run(app: AppHandle) {
    let (warn, crit) = (env_pct("LASTSHOT_GUARD_WARN", 90.0), env_pct("LASTSHOT_GUARD_CRIT", 98.0));
    let mut rules = Rules::new(warn, crit);
    let mut reader = sys::Reader::new();
    let t0 = std::time::Instant::now();
    let mut tick = 0u64;
    let mut last_toast: [f64; 5] = [-1e9; 5];
    let mut lines: [Option<String>; 5] = Default::default();
    let mut last_action: Option<String> = None;
    let mut idle_since: Option<f64> = None;
    let mut sup = Sup::default();
    let mut toasted = false;
    let mut protect = Protect::default();
    let mut explained = false;
    let mut card_news = false;
    loop {
        std::thread::sleep(Duration::from_secs(3));
        tick += 1;
        supervise(&app, t0.elapsed().as_secs_f64(), &mut sup, &mut toasted);
        let (on, dir, reserve, protect_on) = {
            let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
            let s = state.settings.read();
            let rec = s.recording_dir.trim().to_string();
            let dir = if rec.is_empty() { state.output_dir() } else { std::path::PathBuf::from(rec) };
            (s.resource_guard, dir, s.disk_reserve_mb as u64 * 1_000_000, s.resource_guard_mode != "warn")
        };
        // "Nothing is being captured" is watched with the guard off too, so
        // it also clears there (round 2: it stayed forever once said).
        let now = t0.elapsed().as_secs_f64();
        watch_capture(&app, now, &mut idle_since);
        // HR-50: once after the update that added the steps, say what they do.
        if !explained && tick >= 5 {
            explained = explain_steps_once(&app);
        }
        // Once after the update that moved the save card, say what changed.
        if !card_news && tick >= 6 {
            card_news = crate::save_card::announce_once(&app);
        }
        if !on {
            if STATUS.lock().on {
                LEVEL.store(0, Ordering::Relaxed);
                *STATUS.lock() = Status::empty();
                rules = Rules::new(warn, crit);
                lines = Default::default();
            }
            // The guard is off: nothing it turned down stays down.
            if protect.level() > 0 {
                protect = Protect::default();
                if let Some(state) = app.try_state::<crate::commands::AppState>() {
                    state.engine.set_protect(0);
                }
            }
            continue;
        }
        let sample = reader.read(&dir, tick % 2 == 0);
        if let Some(action) = protect_step(&app, &mut protect, &sample, protect_on, now) {
            last_action = Some(action);
        }
        let events = rules.step(&sample, now, reserve);
        let mut top: Option<(String, u64)> = None;
        for ev in events {
            match ev {
                Event::Raised(r, lvl) => {
                    if r == Res::Ram && top.is_none() {
                        top = sys::top_ram_process();
                    }
                    let line = cause_line(r, &sample, top.as_ref(), reserve);
                    lines[r.idx()] = Some(line.clone());
                    log::warn!("[lastshot] resource guard: {line}");
                    if now - last_toast[r.idx()] > 900.0 || lvl == 2 {
                        last_toast[r.idx()] = now;
                        toast(&app, if lvl == 2 { "Lastshot: the PC is almost out of resources" } else { "Lastshot: the PC is running low" }, &line);
                    }
                }
                Event::Cleared(r) => {
                    lines[r.idx()] = None;
                    log::info!("[lastshot] resource guard: {r:?} is fine again");
                }
                Event::StopRecording(r) => {
                    let line = cause_line(r, &sample, top.as_ref(), reserve);
                    let h = app.clone();
                    let stamp = chrono::Local::now().format("%H:%M").to_string();
                    let recording_now = h.try_state::<crate::commands::AppState>().and_then(|s| s.engine.recording_status()).is_some();
                    // Only say "stopped" when a recording was running.
                    if recording_now {
                        last_action = Some(format!("Stopped the recording at {stamp}: {line}"));
                    }
                    log::warn!("[lastshot] resource guard: {} ({line})", if recording_now { "stopping the recording" } else { "memory is critical, no recording to stop" });
                    tauri::async_runtime::spawn(async move {
                        let recording = h.try_state::<crate::commands::AppState>().and_then(|s| s.engine.recording_status()).is_some();
                        if recording {
                            // Said from the result, never "saved" when it is not (R-022).
                            match crate::recording::stop(&h).await {
                                Ok(clip) => toast(&h, "Lastshot stopped your recording to protect the PC", &format!("Saved: {}. {line}", clip.file_name)),
                                Err(e) if e == crate::recording::STOP_IN_PROGRESS => {}
                                Err(e) => toast(&h, "Lastshot stopped your recording to protect the PC", &format!("{e} {line}")),
                            }
                        }
                    });
                }
            }
        }
        // Still-current lines keep their text fresh (the numbers move).
        let worst = rules.worst();
        LEVEL.store(worst, Ordering::Relaxed);
        for r in Res::ALL {
            if rules.level(r) == 0 {
                lines[r.idx()] = None;
            }
        }
        let st = Status {
            on: true,
            level: worst,
            lines: lines.iter().flatten().cloned().collect(),
            ram_pct: sample.ram_pct,
            cpu_pct: sample.cpu_pct,
            gpu_pct: sample.gpu_pct,
            vram_pct: sample.vram_pct,
            disk_free_gb: sample.disk_free.map(|b| b as f32 / GB as f32),
            last_action: last_action.clone(),
        };
        let changed = {
            let mut g = STATUS.lock();
            let changed = g.level != st.level || g.lines != st.lines || g.last_action != st.last_action;
            *g = st.clone();
            changed
        };
        if changed {
            let _ = app.emit(EVT_GUARD, st);
        }
    }
}

/// Runs the guard's steps (L-06) on one reading and tells the engine.
/// Returns the line for "what the guard did last" when the step changed.
fn protect_step(app: &AppHandle, protect: &mut Protect, s: &Sample, on: bool, now: f64) -> Option<String> {
    let state = app.try_state::<crate::commands::AppState>()?;
    let engine = &state.engine;
    let st = engine.stats();
    // A Save (Flushing) or a capture set up again (Recovering, Starting) is
    // still the replay: the steps hold through it (round 2: a save lifted
    // the pause and a rebuild reset the clocks).
    use crate::media::recorder::EngineState;
    let replay = engine.is_running() && !matches!(st.state, EngineState::Idle | EngineState::Error);
    let input = ProtectIn {
        on,
        replay,
        recording: engine.recording_status().is_some(),
        cpu: s.cpu_pct,
        own_cpu: s.own_cpu_pct,
        ram_short: s.ram_total > 0 && s.ram_avail < crate::media::ring_budget::free_floor(s.ram_total),
    };
    let before = protect.level();
    let level = protect.step(&input, now)?;
    let up = level > before;
    engine.set_protect(level);
    let stamp = chrono::Local::now().format("%H:%M").to_string();
    let why = if !input.on {
        "Protect was turned off".to_string()
    } else if !input.replay {
        "the replay stopped".to_string()
    } else if up && input.cpu >= 90.0 {
        format!("the processor was at {:.0}% (Lastshot {:.0}%)", input.cpu, input.own_cpu)
    } else if up && input.ram_short {
        format!("{:.1} GB of memory was free", s.ram_avail as f64 / GB as f64)
    } else if input.cpu < 85.0 && !input.ram_short {
        "the load dropped".to_string()
    } else {
        format!("trying one step back: the processor is at {:.0}%", input.cpu)
    };
    let line = match crate::media::recorder::protect_words(level, engine.config().target_fps) {
        Some(w) => format!("{stamp}: {w} ({why})"),
        None if input.recording => format!("{stamp}: a recording started, so the replay is back to its own settings."),
        None => format!("{stamp}: the replay is back to its own settings ({why})."),
    };
    // The pause is the one step worth a notification (the replay stops
    // keeping new moments); the others show on Home and in the bar.
    if level == 3 {
        toast(app, "Lastshot paused the replay to protect your game", "What it holds can still be saved. It goes on by itself when the PC is less busy, starting fresh after the pause.");
    }
    Some(line)
}

/// What the first run after the update says about the guard's steps (HR-50).
pub const STEPS_EXPLAINED: &str = "New: when your game is short of CPU or memory, Protect the PC now turns the instant replay down by itself (half the frame rate, then less bitrate, then a pause) and back up when the load drops. A recording is never touched. Change it in Settings > General > Protect the PC: Off, Warn only or Protect.";

/// Says once, in Lastshot's window, what the guard's steps do and where to
/// change them (settings from before them read `guard_steps_explained`
/// false). Waits until the window is shown so the note is seen; nothing is
/// changed. True when done (said, or nothing to say).
fn explain_steps_once(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return false };
    let (done, protect) = {
        let s = state.settings.read();
        (s.guard_steps_explained, s.resource_guard && s.resource_guard_mode != "warn")
    };
    if done {
        return true;
    }
    if protect {
        let shown = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
        if !shown {
            return false;
        }
        crate::recording::notice(app, STEPS_EXPLAINED, "info");
    }
    let mut s = state.settings.write();
    s.guard_steps_explained = true;
    if let Err(e) = s.save() {
        log::warn!("[lastshot] resource guard: could not note that the steps were explained: {e}");
    }
    true
}

/// The replay is armed but no frame arrives for 10 s: say so on Home instead
/// of letting the user find out when a save finds nothing.
fn watch_capture(app: &AppHandle, now: f64, idle_since: &mut Option<f64>) {
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
    let st = state.engine.stats();
    let running = matches!(st.state, crate::media::recorder::EngineState::Buffering);
    // The guard's pause is said by itself, not as "nothing is captured".
    let idle = running && st.uptime_seconds >= 15 && st.capture_fps < 0.5 && !st.privacy_active && !st.replay_paused;
    if !idle {
        *idle_since = None;
        state.engine.set_idle_notice(false);
        return;
    }
    let since = *idle_since.get_or_insert(now);
    if now - since >= 10.0 {
        state.engine.set_idle_notice(true);
    }
}

fn toast(app: &AppHandle, title: &str, body: &str) {
    crate::toast::show(app, title, body);
}

// ------------------------------------------------------------ Windows readings

#[cfg(windows)]
mod sys {
    use super::Sample;
    use std::collections::HashMap;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Performance::*;
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes, GetSystemTimes};

    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }

    pub struct Reader {
        prev_sys: Option<(u64, u64)>, // (busy, total)
        prev_own: Option<u64>,
        gpu: Option<Gpu>,
        gpu_tried: bool,
        last_gpu: (Option<f32>, Option<f32>),
        vram_total: Option<u64>,
        own_vram: Option<u64>,
    }

    impl Reader {
        pub fn new() -> Self {
            Reader { prev_sys: None, prev_own: None, gpu: None, gpu_tried: false, last_gpu: (None, None), vram_total: None, own_vram: None }
        }

        pub fn read(&mut self, dir: &std::path::Path, gpu_now: bool) -> Sample {
            let mut s = Sample::default();
            unsafe {
                let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
                if GlobalMemoryStatusEx(&mut m).is_ok() {
                    s.ram_pct = m.dwMemoryLoad as f32;
                    s.ram_total = m.ullTotalPhys;
                    s.ram_avail = m.ullAvailPhys;
                }
                let (mut i, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
                if GetSystemTimes(Some(&mut i), Some(&mut k), Some(&mut u)).is_ok() {
                    // Kernel time includes idle time.
                    let total = ft(k) + ft(u);
                    let busy = total.saturating_sub(ft(i));
                    let (mut c, mut e, mut kk, mut uu) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
                    let own = if GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut kk, &mut uu).is_ok() { ft(kk) + ft(uu) } else { 0 };
                    if let Some((pb, pt)) = self.prev_sys {
                        let dt = total.saturating_sub(pt) as f32;
                        if dt > 0.0 {
                            s.cpu_pct = (busy.saturating_sub(pb) as f32 / dt * 100.0).clamp(0.0, 100.0);
                            if let Some(po) = self.prev_own {
                                s.own_cpu_pct = (own.saturating_sub(po) as f32 / dt * 100.0).clamp(0.0, 100.0);
                            }
                        }
                    }
                    self.prev_sys = Some((busy, total));
                    self.prev_own = Some(own);
                }
            }
            s.own_ram = crate::media::recorder::process_rss_bytes();
            // Bounded: a dead share must not freeze the guard (R-015).
            s.disk_free = crate::media::recorder::free_space_within(dir, std::time::Duration::from_secs(2));
            if gpu_now {
                if !self.gpu_tried {
                    self.gpu_tried = true;
                    self.gpu = Gpu::open();
                    self.vram_total = vram_total();
                }
                if let Some(g) = self.gpu.as_mut() {
                    let (util, used, own) = g.read();
                    let vp = match (used, self.vram_total) {
                        (Some(u), Some(t)) if t > 512 * 1024 * 1024 => Some((u as f64 / t as f64 * 100.0).min(100.0) as f32),
                        _ => None,
                    };
                    self.last_gpu = (util, vp);
                    self.own_vram = own;
                }
            }
            s.gpu_pct = self.last_gpu.0;
            s.vram_pct = self.last_gpu.1;
            s.own_vram = self.own_vram;
            s
        }
    }

    /// Dedicated video memory of the biggest adapter (integrated GPUs have a
    /// token amount, so no VRAM reading for them).
    fn vram_total() -> Option<u64> {
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
        unsafe {
            let f: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
            let mut best = 0u64;
            let mut i = 0;
            while let Ok(a) = f.EnumAdapters1(i) {
                if let Ok(d) = a.GetDesc1() {
                    best = best.max(d.DedicatedVideoMemory as u64);
                }
                i += 1;
            }
            (best > 0).then_some(best)
        }
    }

    struct Gpu {
        query: isize,
        engine: isize,
        mem: isize,
        /// Per-process video memory (to say what Lastshot itself holds).
        own: Option<isize>,
    }

    impl Gpu {
        fn open() -> Option<Gpu> {
            unsafe {
                let mut q = 0isize;
                if PdhOpenQueryW(PCWSTR::null(), 0, &mut q) != 0 {
                    return None;
                }
                let add = |path: &str| -> Option<isize> {
                    let w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
                    let mut h = 0isize;
                    (PdhAddEnglishCounterW(q, PCWSTR(w.as_ptr()), 0, &mut h) == 0).then_some(h)
                };
                let engine = add(r"\GPU Engine(*)\Utilization Percentage");
                let mem = add(r"\GPU Adapter Memory(*)\Dedicated Usage");
                let own = add(r"\GPU Process Memory(*)\Dedicated Usage");
                match (engine, mem) {
                    (Some(engine), Some(mem)) => {
                        let _ = PdhCollectQueryData(q);
                        Some(Gpu { query: q, engine, mem, own })
                    }
                    _ => {
                        PdhCloseQuery(q);
                        None
                    }
                }
            }
        }

        /// (busiest engine's utilisation in %, dedicated video memory in use).
        /// (busiest engine %, dedicated video memory in use, Lastshot's own).
        fn read(&mut self) -> (Option<f32>, Option<u64>, Option<u64>) {
            unsafe {
                if PdhCollectQueryData(self.query) != 0 {
                    return (None, None, None);
                }
            }
            let engines = array(self.engine);
            let mems = array(self.mem);
            // Engines: sum the processes of each engine (same luid, engine
            // number and type), take the busiest 3D / compute one.
            let mut per: HashMap<String, f64> = HashMap::new();
            for (name, v) in engines {
                let Some(at) = name.find("luid_") else { continue };
                let key = &name[at..];
                if key.contains("engtype_3D") || key.contains("engtype_Compute") || key.contains("engtype_Cuda") {
                    *per.entry(key.to_string()).or_default() += v;
                }
            }
            let util = per.values().cloned().fold(None, |m: Option<f64>, v| Some(m.map_or(v, |x| x.max(v)))).map(|v| v.min(100.0) as f32);
            // Memory: the adapter with the most in use (the real GPU).
            let used = mems.into_iter().map(|(_, v)| v as u64).max();
            // Ours: the instances named pid_<our id>_...
            let tag = format!("pid_{}_", std::process::id());
            let own = self.own.map(|c| array(c).into_iter().filter(|(n, _)| n.contains(&tag)).map(|(_, v)| v as u64).sum());
            (util, used, own)
        }
    }

    impl Drop for Gpu {
        fn drop(&mut self) {
            unsafe {
                PdhCloseQuery(self.query);
            }
        }
    }

    /// The (instance, value) pairs of a wildcard counter.
    fn array(counter: isize) -> Vec<(String, f64)> {
        unsafe {
            let (mut size, mut count) = (0u32, 0u32);
            let r = PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, None);
            if r != 0x8000_07D2 || size == 0 {
                return Vec::new();
            }
            let mut buf = vec![0u8; size as usize + 64];
            let p = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            if PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, Some(p)) != 0 {
                return Vec::new();
            }
            let items = std::slice::from_raw_parts(p, count as usize);
            items
                .iter()
                .filter(|it| it.FmtValue.CStatus == 0 || it.FmtValue.CStatus == 1)
                .map(|it| (it.szName.to_string().unwrap_or_default(), it.FmtValue.Anonymous.doubleValue))
                .collect()
        }
    }

    /// The program using the most memory (all its processes together).
    pub fn top_ram_process() -> Option<(String, u64)> {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
        use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
        use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let mut by_name: HashMap<String, u64> = HashMap::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut ok = Process32FirstW(snap, &mut e).is_ok();
            while ok {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let name = String::from_utf16_lossy(&e.szExeFile[..len]);
                if let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, e.th32ProcessID) {
                    let mut pmc = PROCESS_MEMORY_COUNTERS::default();
                    if GetProcessMemoryInfo(h, &mut pmc, std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32).is_ok() {
                        *by_name.entry(name).or_default() += pmc.WorkingSetSize as u64;
                    }
                    let _ = CloseHandle(h);
                }
                ok = Process32NextW(snap, &mut e).is_ok();
            }
            let _ = CloseHandle(snap);
        }
        by_name.into_iter().max_by_key(|(_, b)| *b)
    }
}

#[cfg(not(windows))]
mod sys {
    use super::Sample;
    pub struct Reader;
    impl Reader {
        pub fn new() -> Self {
            Reader
        }
        pub fn read(&mut self, _dir: &std::path::Path, _gpu: bool) -> Sample {
            Sample::default()
        }
    }
    pub fn top_ram_process() -> Option<(String, u64)> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(ram: f32) -> Sample {
        Sample { ram_pct: ram, ram_total: 24 * GB, ram_avail: 2 * GB, ..Default::default() }
    }

    #[test]
    fn warns_after_a_short_while_not_on_a_spike() {
        let mut r = Rules::new(90.0, 98.0);
        assert!(r.step(&s(95.0), 0.0, GB).is_empty()); // first reading: wait
        assert!(r.step(&s(60.0), 3.0, GB).is_empty()); // a spike: forgotten
        assert!(r.step(&s(95.0), 6.0, GB).is_empty());
        assert_eq!(r.step(&s(95.0), 12.0, GB), vec![Event::Raised(Res::Ram, 1)]);
        assert_eq!(r.worst(), 1);
    }

    #[test]
    fn critical_pauses_work_first_then_stops_the_recording_once() {
        let mut r = Rules::new(90.0, 98.0);
        r.step(&s(99.0), 0.0, GB);
        assert_eq!(r.step(&s(99.0), 6.0, GB), vec![Event::Raised(Res::Ram, 2)]);
        assert_eq!(r.worst(), 2); // optional work waits from here on
        assert!(r.step(&s(99.0), 12.0, GB).is_empty());
        assert_eq!(r.step(&s(99.0), 18.0, GB), vec![Event::StopRecording(Res::Ram)]);
        assert!(r.step(&s(99.0), 30.0, GB).is_empty()); // once only
        assert_eq!(r.step(&s(70.0), 33.0, GB), vec![Event::Cleared(Res::Ram)]);
        assert_eq!(r.worst(), 0);
    }

    #[test]
    fn cpu_and_gpu_only_warn_and_need_longer() {
        let mut r = Rules::new(90.0, 98.0);
        let hot = Sample { cpu_pct: 99.0, gpu_pct: Some(99.0), ..s(50.0) };
        assert!(r.step(&hot, 0.0, GB).is_empty());
        assert!(r.step(&hot, 12.0, GB).is_empty());
        let ev = r.step(&hot, 15.0, GB);
        assert!(ev.contains(&Event::Raised(Res::Cpu, 2)) && ev.contains(&Event::Raised(Res::Gpu, 2)));
        assert!(!r.step(&hot, 60.0, GB).iter().any(|e| matches!(e, Event::StopRecording(_))));
    }

    #[test]
    fn hysteresis_keeps_a_warning_until_clearly_lower() {
        let mut r = Rules::new(90.0, 98.0);
        r.step(&s(92.0), 0.0, GB);
        r.step(&s(92.0), 6.0, GB);
        assert!(r.step(&s(88.0), 9.0, GB).is_empty()); // between 85 and 90: still warned
        assert_eq!(r.worst(), 1);
        assert_eq!(r.step(&s(80.0), 12.0, GB), vec![Event::Cleared(Res::Ram)]);
    }

    #[test]
    fn drive_is_measured_against_what_lastshot_keeps_free() {
        let low = Sample { disk_free: Some(3 * GB), ..s(10.0) };
        assert_eq!(value(Res::Disk, &low, GB), Some(91.0)); // 3 GB: warn (limit 5 GB)
        let crit = Sample { disk_free: Some(GB + GB / 4), ..s(10.0) };
        assert_eq!(value(Res::Disk, &crit, GB), Some(99.0));
        let ok = Sample { disk_free: Some(200 * GB), ..s(10.0) };
        assert_eq!(value(Res::Disk, &ok, GB), Some(0.0));
    }

    #[test]
    fn a_replay_that_stays_down_is_started_again_then_given_up_on() {
        let mut s = Sup::default();
        assert_eq!(s.step(true, 0.0), Step::Nothing); // grace: a restart is under way
        assert_eq!(s.step(true, 5.0), Step::Nothing);
        assert_eq!(s.step(true, 6.0), Step::Retry(1));
        assert_eq!(s.step(true, 10.0), Step::Nothing); // waits 15 s between tries
        assert_eq!(s.step(true, 21.0), Step::Retry(2));
        assert_eq!(s.step(true, 81.0), Step::Retry(3));
        assert_eq!(s.step(true, 201.0), Step::Retry(4));
        assert_eq!(s.step(true, 501.0), Step::Retry(5));
        assert_eq!(s.step(true, 801.0), Step::GiveUp);
        assert_eq!(s.step(true, 900.0), Step::Nothing);
        // Healthy for 30 s: the count starts again.
        s.step(false, 1000.0);
        assert_eq!(s.step(false, 1031.0), Step::Nothing);
        assert_eq!(s.step(true, 1100.0), Step::Nothing);
        assert_eq!(s.step(true, 1106.0), Step::Retry(1));
    }

    #[test]
    fn the_cause_line_names_the_biggest_program() {
        let l = cause_line(Res::Ram, &Sample { own_ram: GB / 2, ..s(93.0) }, Some(&("chrome.exe".into(), 6 * GB)), GB);
        assert!(l.contains("93%") && l.contains("chrome.exe 6.0 GB") && l.contains("Lastshot uses 0.5 GB"), "{l}");
    }

    fn busy(cpu: f32, own: f32) -> ProtectIn {
        ProtectIn { on: true, replay: true, recording: false, cpu, own_cpu: own, ram_short: false }
    }

    /// Runs `p` from `from` to `to` seconds, one reading every 3 s (as the
    /// guard does); returns the steps it took.
    fn run(p: &mut Protect, i: ProtectIn, from: f64, to: f64) -> Vec<u8> {
        let mut out = Vec::new();
        let mut t = from;
        while t <= to {
            if let Some(l) = p.step(&i, t) {
                out.push(l);
            }
            t += 3.0;
        }
        out
    }

    #[test]
    fn protect_steps_down_one_at_a_time_and_undoes_them_last_first() {
        let mut p = Protect::default();
        // A busy CPU that Lastshot is part of (the software encoder).
        assert_eq!(run(&mut p, busy(97.0, 12.0), 0.0, 12.0), Vec::<u8>::new(), "not on a short spike");
        assert_eq!(run(&mut p, busy(97.0, 12.0), 15.0, 15.0), vec![1], "half the frame rate after 15 s");
        assert_eq!(run(&mut p, busy(97.0, 12.0), 18.0, 30.0), vec![2], "then the bitrate");
        assert_eq!(run(&mut p, busy(97.0, 12.0), 33.0, 45.0), vec![3], "then the pause");
        assert_eq!(run(&mut p, busy(97.0, 12.0), 48.0, 120.0), Vec::<u8>::new(), "never past the pause");
        // Busy but no longer because of us, and not calm: it holds.
        assert_eq!(run(&mut p, busy(92.0, 1.0), 123.0, 300.0), Vec::<u8>::new());
        // Calm: undone one by one, 30 s apart.
        assert_eq!(run(&mut p, busy(40.0, 1.0), 303.0, 333.0), vec![2]);
        assert_eq!(run(&mut p, busy(40.0, 1.0), 336.0, 420.0), vec![1, 0]);
        assert_eq!(p.level(), 0);
    }

    #[test]
    fn a_game_that_keeps_the_cpu_busy_alone_is_left_alone() {
        let mut p = Protect::default();
        assert!(run(&mut p, busy(99.0, 1.5), 0.0, 600.0).is_empty());
    }

    #[test]
    fn short_memory_goes_to_the_bitrate_step_but_never_pauses() {
        let mut p = Protect::default();
        let i = ProtectIn { ram_short: true, ..busy(50.0, 1.0) };
        assert_eq!(run(&mut p, i, 0.0, 300.0), vec![1, 2]);
        let calm = busy(50.0, 1.0);
        assert_eq!(run(&mut p, calm, 303.0, 400.0), vec![1, 0]);
    }

    #[test]
    fn between_85_and_90_percent_a_step_holds_then_one_is_tried_back_after_5_minutes() {
        let mut p = Protect::default();
        assert_eq!(run(&mut p, busy(97.0, 12.0), 0.0, 15.0), vec![1]);
        // 87 %: not pressed (under 90), not calm (over 85): it holds ...
        assert!(run(&mut p, busy(87.0, 2.0), 18.0, 315.0).is_empty(), "held for under 5 minutes");
        // ... and after 5 minutes held, one step back on trial.
        assert_eq!(run(&mut p, busy(87.0, 2.0), 318.0, 330.0), vec![0]);
        assert_eq!(p.level(), 0);
        // 84 % is calm: undone after the usual 30 s.
        let mut p = Protect::default();
        run(&mut p, busy(97.0, 12.0), 0.0, 15.0);
        assert_eq!(run(&mut p, busy(84.0, 2.0), 18.0, 48.0), vec![0]);
    }

    #[test]
    fn a_step_still_under_its_pressure_is_never_tried_back() {
        // Short memory keeps step 2: no trial while it lasts.
        let mut p = Protect::default();
        let short = ProtectIn { ram_short: true, ..busy(50.0, 1.0) };
        assert_eq!(run(&mut p, short, 0.0, 30.0), vec![1, 2]);
        assert!(run(&mut p, short, 33.0, 1200.0).is_empty());
        assert_eq!(p.level(), 2);
    }

    #[test]
    fn a_recording_warn_only_or_a_stopped_replay_undo_everything_at_once() {
        for stop in [
            ProtectIn { recording: true, ..busy(97.0, 12.0) },
            ProtectIn { on: false, ..busy(97.0, 12.0) },
            ProtectIn { replay: false, ..busy(97.0, 12.0) },
        ] {
            let mut p = Protect::default();
            run(&mut p, busy(97.0, 12.0), 0.0, 33.0);
            assert_eq!(p.level(), 2);
            assert_eq!(p.step(&stop, 36.0), Some(0));
            assert_eq!(p.step(&stop, 600.0), None, "and nothing while it lasts");
        }
    }

    #[test]
    fn a_blip_of_calm_does_not_undo_and_a_blip_of_load_does_not_step() {
        let mut p = Protect::default();
        run(&mut p, busy(97.0, 12.0), 0.0, 15.0);
        assert_eq!(p.level(), 1);
        // 20 s calm, then busy again (not because of us): still step 1.
        run(&mut p, busy(40.0, 1.0), 18.0, 38.0);
        run(&mut p, busy(85.0, 1.0), 41.0, 44.0);
        assert!(run(&mut p, busy(40.0, 1.0), 47.0, 74.0).is_empty(), "the calm clock started over");
        assert_eq!(run(&mut p, busy(40.0, 1.0), 77.0, 77.0), vec![0]);
        // A load spike shorter than 15 s does not step.
        assert!(run(&mut p, busy(97.0, 12.0), 80.0, 92.0).is_empty());
        assert!(run(&mut p, busy(40.0, 1.0), 95.0, 95.0).is_empty());
        assert!(run(&mut p, busy(97.0, 12.0), 98.0, 110.0).is_empty());
    }

    #[test]
    fn the_video_memory_line_says_what_lastshot_holds() {
        let l = cause_line(Res::Vram, &Sample { vram_pct: Some(96.0), own_vram: Some(188_743_680), ..s(50.0) }, None, GB);
        assert!(l.contains("96%") && l.contains("Lastshot uses 180 MB"), "{l}");
        let l = cause_line(Res::Vram, &Sample { vram_pct: Some(96.0), ..s(50.0) }, None, GB);
        assert!(l.contains("not video memory"), "{l}");
    }
}
