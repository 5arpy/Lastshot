//! Discord Rich Presence: while Lastshot is in use, your Discord profile
//! shows "Lastshot · Clipping Roblox" (or "Recording ..."), with the app icon
//! and the time it has been going on.
//!
//! How it works: Discord listens on a local named pipe
//! (`\\.\pipe\discord-ipc-0` .. `-9`; Discord, PTB and Canary each take one).
//! We open it like a file, say hello with our (public) application id, then
//! send `SET_ACTIVITY` frames. Nothing leaves the PC except to the Discord app
//! running on it: no network, no account, no new crate.
//!
//! Rules this module keeps:
//! - Own background thread, one tick a second. Nothing runs on the capture
//!   path, the UI thread or the hotkey thread (latency rules in CLAUDE.md).
//! - Discord not running is the normal case: a failed connect costs a few
//!   microseconds, repeats every 20 s and writes nothing to the log.
//! - Only a *game's* name is ever shown, and only from its exe name or file
//!   description, never a window title (so a browser tab, a chat or a document
//!   can never leak). A non-game in front shows no name at all.
//! - Discord limits updates (about 5 per 20 s): changes are coalesced and
//!   spaced, the newest state always wins.
//! - Turning it off, quitting, or Discord closing clears the activity.
//! - Test copies (`LASTSHOT_TEST_INSTANCE=1`) never connect unless
//!   `LASTSHOT_DISCORD_TEST=1` asks for it.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};

/// Lastshot's Discord application (public id, not a secret).
pub const APP_ID: &str = "1577036021420400852";
/// The art asset (the app icon), uploaded in the Discord developer portal.
const LARGE_IMAGE: &str = "lastshot";
/// A second, optional asset: a small red dot shown while recording. Not
/// uploaded yet: flip this to `true` once an asset with the key `rec` exists.
const HAS_REC_ASSET: bool = false;
const REC_IMAGE: &str = "rec";
const DOWNLOAD_URL: &str = "https://github.com/5arpy/Lastshot/releases/latest";
const BUTTON_LABEL: &str = "Get Lastshot";

/// How often a missing Discord is looked for.
const RETRY_MS: u64 = 20_000;
/// After a connection broke (Discord restarting): look again sooner.
const RETRY_AFTER_LOSS_MS: u64 = 4_000;
/// Discord allows about 5 updates per 20 s; stay clearly under it.
const MAX_PER_WINDOW: usize = 4;
const WINDOW_MS: u64 = 20_000;
/// Minimum spacing between two updates.
const MIN_GAP_MS: u64 = 3_000;
/// A game that left the front (alt-tab to a browser) is still "the game"
/// for this long, so the status does not flicker.
const STICKY_SECS: u64 = 45;
/// The most a frame body may be; anything larger is not Discord talking.
const MAX_FRAME: usize = 64 * 1024;

// ---------------------------------------------------------------- the frames

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

/// One IPC frame: little-endian opcode, little-endian length, JSON body.
pub fn encode_frame(op: u32, payload: &str) -> Vec<u8> {
    let body = payload.as_bytes();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    out
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decoded {
    /// Not a whole frame yet.
    NeedMore,
    Frame(u32, String),
    /// A length no Discord would send: drop the connection.
    Bad,
}

/// Takes one whole frame off the front of `buf`, if it is there.
pub fn decode_frame(buf: &mut Vec<u8>) -> Decoded {
    if buf.len() < 8 {
        return Decoded::NeedMore;
    }
    let op = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    let len = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
    if len > MAX_FRAME {
        return Decoded::Bad;
    }
    if buf.len() < 8 + len {
        return Decoded::NeedMore;
    }
    let body = String::from_utf8_lossy(&buf[8..8 + len]).into_owned();
    buf.drain(..8 + len);
    Decoded::Frame(op, body)
}

// -------------------------------------------------------- what to show (pure)

/// The four switches in Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Prefs {
    pub enabled: bool,
    pub show_game: bool,
    pub show_button: bool,
    pub show_idle: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rec {
    pub paused: bool,
    /// Seconds written so far (pauses not counted).
    pub seconds: f32,
}

/// One look at the app, taken every tick.
#[derive(Debug, Clone, PartialEq)]
pub struct Raw {
    pub prefs: Prefs,
    pub replay_on: bool,
    pub recording: Option<Rec>,
    /// The name of the game in front right now (never a window title).
    pub game_now: Option<String>,
    /// Pro edition: other text, no download button.
    pub pro: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Replay,
    Recording,
    RecordingPaused,
    Idle,
}

/// What is shown, without the time (so equal views are the same activity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub kind: Kind,
    /// Set only when "Show the game name" is on.
    pub game: Option<String>,
}

/// The view for this moment; `None` shows nothing (idle without "Show when
/// idle", or the feature off).
pub fn view_of(raw: &Raw, game: Option<&str>) -> Option<View> {
    if !raw.prefs.enabled {
        return None;
    }
    let kind = if let Some(r) = raw.recording {
        if r.paused {
            Kind::RecordingPaused
        } else {
            Kind::Recording
        }
    } else if raw.replay_on {
        Kind::Replay
    } else if raw.prefs.show_idle {
        Kind::Idle
    } else {
        return None;
    };
    let game = if raw.prefs.show_game { game.map(str::to_string) } else { None };
    Some(View { kind, game })
}

/// The two lines Discord shows under "Lastshot": (details, state).
pub fn lines(v: &View) -> (String, Option<String>) {
    match (v.kind, v.game.as_deref()) {
        (Kind::Replay, Some(g)) => (format!("Clipping {g}"), Some("Instant replay on".into())),
        (Kind::Replay, None) => ("Instant replay on".into(), None),
        (Kind::Recording, Some(g)) => (format!("Recording {g}"), Some("Screen recording".into())),
        (Kind::Recording, None) => ("Recording".into(), Some("Screen recording".into())),
        (Kind::RecordingPaused, Some(g)) => (format!("Recording {g}"), Some("Paused".into())),
        (Kind::RecordingPaused, None) => ("Recording".into(), Some("Paused".into())),
        (Kind::Idle, _) => ("Using Lastshot".into(), Some("Replay, clips and screenshots".into())),
    }
}

/// The SET_ACTIVITY activity object.
pub fn activity_json(v: &View, since_unix: u64, prefs: &Prefs, pro: bool) -> Value {
    let (details, state) = lines(v);
    let mut a = json!({
        "details": details,
        "assets": {
            "large_image": LARGE_IMAGE,
            "large_text": if pro { "Lastshot Pro" } else { "Lastshot, free instant replay for Windows" },
        },
    });
    if let Some(s) = state {
        a["state"] = json!(s);
    }
    // Idle has no running time worth showing; the rest count up.
    if v.kind != Kind::Idle && v.kind != Kind::RecordingPaused {
        a["timestamps"] = json!({ "start": since_unix });
    }
    if HAS_REC_ASSET && matches!(v.kind, Kind::Recording | Kind::RecordingPaused) {
        a["assets"]["small_image"] = json!(REC_IMAGE);
        a["assets"]["small_text"] = json!("Recording");
    }
    if prefs.show_button && !pro {
        a["buttons"] = json!([{ "label": BUTTON_LABEL, "url": DOWNLOAD_URL }]);
    }
    a
}

/// Keeps "the game" steady while the user alt-tabs for a moment.
#[derive(Default)]
pub struct GameTracker {
    last: Option<(String, u64)>,
}

impl GameTracker {
    pub fn resolve(&mut self, now_unix: u64, current: Option<String>) -> Option<String> {
        match current {
            Some(g) => {
                self.last = Some((g.clone(), now_unix));
                Some(g)
            }
            None => match &self.last {
                Some((g, at)) if now_unix.saturating_sub(*at) <= STICKY_SECS => Some(g.clone()),
                _ => {
                    self.last = None;
                    None
                }
            },
        }
    }
}

/// When the current view began, for Discord's elapsed time. A recording counts
/// from its own start (its length now), everything else from the moment the
/// view appeared.
#[derive(Default)]
pub struct Timeline {
    key: Option<View>,
    since: u64,
}

impl Timeline {
    pub fn since(&mut self, v: &View, now_unix: u64, rec_seconds: f32) -> u64 {
        // The game name changing mid-recording does not restart the clock.
        let same_run = self.key.as_ref().is_some_and(|k| {
            k.kind == v.kind && (k.game == v.game || matches!(v.kind, Kind::Recording | Kind::RecordingPaused))
        });
        if !same_run {
            self.since = match v.kind {
                Kind::Recording | Kind::RecordingPaused => now_unix.saturating_sub(rec_seconds.max(0.0) as u64),
                _ => now_unix,
            };
        }
        self.key = Some(v.clone());
        self.since
    }
}

/// Spaces updates out: never two within `MIN_GAP_MS`, never more than
/// `MAX_PER_WINDOW` in `WINDOW_MS`; an update equal to the last one is not sent.
#[derive(Default)]
pub struct Limiter {
    sent: VecDeque<u64>,
    last: Option<Option<Value>>,
}

impl Limiter {
    /// True when `wanted` should be sent now (and counts it as sent).
    pub fn take(&mut self, now_ms: u64, wanted: &Option<Value>) -> bool {
        if self.last.as_ref() == Some(wanted) {
            return false;
        }
        // First thing after connecting: nothing to clear, nothing to show.
        if self.last.is_none() && wanted.is_none() {
            self.last = Some(None);
            return false;
        }
        while self.sent.front().is_some_and(|t| now_ms.saturating_sub(*t) > WINDOW_MS) {
            self.sent.pop_front();
        }
        if self.sent.back().is_some_and(|t| now_ms.saturating_sub(*t) < MIN_GAP_MS) || self.sent.len() >= MAX_PER_WINDOW {
            return false;
        }
        self.sent.push_back(now_ms);
        self.last = Some(wanted.clone());
        true
    }

    /// A new connection starts from nothing.
    pub fn reset_connection(&mut self) {
        self.last = None;
    }
}

// ---------------------------------------------------------------- game gate

/// Windows that are never a game, even when they fill the screen
/// (a fullscreen video, a presentation, a browser in F11).
fn never_a_game(stem: &str) -> bool {
    crate::appname::is_not_an_app(stem)
        || matches!(
            stem,
            "chrome" | "msedge" | "firefox" | "brave" | "opera" | "opera_gx" | "vivaldi" | "arc" | "iexplore"
                | "discord" | "discordptb" | "discordcanary" | "slack" | "teams" | "ms-teams" | "telegram"
                | "whatsapp" | "signal" | "zoom" | "skype"
                | "vlc" | "mpv" | "mpc-hc64" | "mpc-be64" | "potplayermini64" | "wmplayer" | "spotify"
                | "code" | "devenv" | "idea64" | "notepad" | "notepad++" | "winword" | "excel" | "powerpnt"
                | "onenote" | "outlook" | "acrord32" | "acrobat" | "mspaint"
                | "obs64" | "obs32" | "streamlabs desktop" | "robloxstudiobeta" | "blender" | "premiere pro"
                | "afterfx" | "resolve" | "photoshop" | "figma"
        )
}

/// The display name when `exe` in front is a game, else `None`. A game is: a
/// well-known game, an exe the user mapped to a capture profile, or an
/// unknown app that fills its whole monitor (borderless / exclusive full
/// screen), unless it is on the never-a-game list. `describe` gives the
/// name for the last two (the exe's own description, read lazily).
pub fn game_name(exe: &str, mapped: bool, fullscreen: bool, describe: impl FnOnce() -> String) -> Option<String> {
    let lower = exe.to_ascii_lowercase();
    let stem = lower.trim_end_matches(".exe");
    if never_a_game(stem) {
        return None;
    }
    if let Some(n) = crate::appname::known_game(stem) {
        return Some(n.to_string());
    }
    if mapped || fullscreen {
        let n = describe();
        let n = n.trim();
        return (!n.is_empty()).then(|| n.chars().take(48).collect());
    }
    None
}

// -------------------------------------------------------------- the pipe

#[cfg(windows)]
mod pipe {
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::io::AsRawHandle;

    /// The pipes of Discord, PTB and Canary, in the order they are tried.
    pub fn default_paths() -> Vec<String> {
        (0..10).map(|i| format!(r"\\.\pipe\discord-ipc-{i}")).collect()
    }

    pub fn open_first(paths: &[String]) -> Option<File> {
        paths.iter().find_map(|p| OpenOptions::new().read(true).write(true).open(p).ok())
    }

    /// Bytes waiting to be read, without waiting. An error means the pipe is gone.
    pub fn available(f: &File) -> io::Result<usize> {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Pipes::PeekNamedPipe;
        let mut avail = 0u32;
        unsafe {
            PeekNamedPipe(HANDLE(f.as_raw_handle() as _), None, 0, None, Some(&mut avail), None)
                .map_err(|e| io::Error::new(io::ErrorKind::BrokenPipe, e.to_string()))?;
        }
        Ok(avail as usize)
    }
}

#[cfg(not(windows))]
mod pipe {
    use std::fs::File;
    use std::io;
    pub fn default_paths() -> Vec<String> {
        Vec::new()
    }
    pub fn open_first(_: &[String]) -> Option<File> {
        None
    }
    pub fn available(_: &File) -> io::Result<usize> {
        Err(io::Error::new(io::ErrorKind::BrokenPipe, "no pipes here"))
    }
}

struct Conn {
    file: std::fs::File,
    buf: Vec<u8>,
    nonce: u64,
}

#[derive(Debug)]
enum ConnErr {
    Closed,
    Io,
}

impl Conn {
    fn write_frame(&mut self, op: u32, body: &str) -> Result<(), ConnErr> {
        let f = encode_frame(op, body);
        self.file.write_all(&f).and_then(|_| self.file.flush()).map_err(|_| ConnErr::Io)
    }

    /// Reads whatever is waiting and answers pings. Returns the JSON bodies
    /// of the data frames.
    fn pump(&mut self) -> Result<Vec<String>, ConnErr> {
        let mut out = Vec::new();
        loop {
            let n = pipe::available(&self.file).map_err(|_| ConnErr::Closed)?;
            if n > 0 {
                let mut chunk = vec![0u8; n.min(8192)];
                let got = self.file.read(&mut chunk).map_err(|_| ConnErr::Closed)?;
                if got == 0 {
                    return Err(ConnErr::Closed);
                }
                self.buf.extend_from_slice(&chunk[..got]);
            }
            match decode_frame(&mut self.buf) {
                Decoded::Frame(OP_PING, body) => self.write_frame(OP_PONG, &body)?,
                Decoded::Frame(OP_CLOSE, _) => return Err(ConnErr::Closed),
                Decoded::Frame(_, body) => out.push(body),
                Decoded::Bad => return Err(ConnErr::Closed),
                Decoded::NeedMore if n == 0 => return Ok(out),
                Decoded::NeedMore => {}
            }
        }
    }

    /// Hello, then wait (up to 3 s) for READY.
    fn handshake(&mut self) -> Result<(), ConnErr> {
        let hello = json!({ "v": 1, "client_id": APP_ID }).to_string();
        self.write_frame(OP_HANDSHAKE, &hello)?;
        for _ in 0..150 {
            for body in self.pump()? {
                let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                if v["evt"] == "READY" {
                    return Ok(());
                }
                if v["evt"] == "ERROR" {
                    return Err(ConnErr::Io);
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err(ConnErr::Io)
    }

    fn set_activity(&mut self, activity: &Option<Value>) -> Result<(), ConnErr> {
        self.nonce += 1;
        let msg = json!({
            "cmd": "SET_ACTIVITY",
            "args": { "pid": std::process::id(), "activity": activity },
            "nonce": format!("lastshot-{}", self.nonce),
        });
        self.write_frame(OP_FRAME, &msg.to_string())
    }
}

// ---------------------------------------------------------------- the core

/// Clock for one tick.
#[derive(Clone, Copy)]
pub struct Clock {
    pub ms: u64,
    pub unix: u64,
}

/// What the Settings line shows.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The switch is on.
    pub enabled: bool,
    /// Connected to a running Discord.
    pub connected: bool,
    /// What friends see right now ("" = nothing is shown).
    pub details: String,
    pub state: String,
}

static STATUS: Mutex<Status> = Mutex::new(Status { enabled: false, connected: false, details: String::new(), state: String::new() });

pub struct Core {
    paths: Vec<String>,
    conn: Option<Conn>,
    next_try_ms: u64,
    game: GameTracker,
    timeline: Timeline,
    limiter: Limiter,
    log_state: Option<bool>,
    pub status: Status,
}

impl Core {
    pub fn new(paths: Vec<String>) -> Self {
        Core { paths, conn: None, next_try_ms: 0, game: GameTracker::default(), timeline: Timeline::default(), limiter: Limiter::default(), log_state: None, status: Status::default() }
    }

    pub fn connected(&self) -> bool {
        self.conn.is_some()
    }

    fn note(&mut self, connected: bool) {
        // One log line per change, never per retry.
        if self.log_state != Some(connected) {
            if connected || self.log_state.is_some() {
                log::info!("[discord] {}", if connected { "connected to Discord" } else { "Discord went away" });
            }
            self.log_state = Some(connected);
        }
    }

    fn drop_conn(&mut self, now_ms: u64) {
        self.conn = None;
        self.next_try_ms = now_ms + RETRY_AFTER_LOSS_MS;
        self.note(false);
    }

    /// One look-and-act step.
    pub fn tick(&mut self, raw: &Raw, clock: Clock) {
        if !raw.prefs.enabled {
            self.shut(clock.ms);
            self.status = Status::default();
            return;
        }
        let game = self.game.resolve(clock.unix, raw.game_now.clone());
        let view = view_of(raw, game.as_deref());
        let rec_secs = raw.recording.map(|r| r.seconds).unwrap_or(0.0);
        let wanted = view.as_ref().map(|v| {
            let since = self.timeline.since(v, clock.unix, rec_secs);
            activity_json(v, since, &raw.prefs, raw.pro)
        });
        let (details, state) = view.as_ref().map(lines).unwrap_or_default();

        if self.conn.is_none() && clock.ms >= self.next_try_ms {
            match pipe::open_first(&self.paths) {
                Some(file) => {
                    let mut c = Conn { file, buf: Vec::new(), nonce: 0 };
                    if c.handshake().is_ok() {
                        self.limiter.reset_connection();
                        self.conn = Some(c);
                        self.note(true);
                    } else {
                        self.next_try_ms = clock.ms + RETRY_MS;
                    }
                }
                None => self.next_try_ms = clock.ms + RETRY_MS,
            }
        }
        if let Some(c) = self.conn.as_mut() {
            let mut lost = c.pump().is_err();
            if !lost && self.limiter.take(clock.ms, &wanted) {
                lost = c.set_activity(&wanted).is_err();
            }
            if lost {
                self.drop_conn(clock.ms);
            }
        }
        self.status = Status { enabled: true, connected: self.conn.is_some(), details, state: state.unwrap_or_default() };
    }

    /// Clears the activity and closes the pipe (switch turned off, quit).
    pub fn shut(&mut self, now_ms: u64) {
        if let Some(mut c) = self.conn.take() {
            let _ = c.set_activity(&None);
            let _ = c.file.flush();
            // The pipe closes when `c` drops; Discord also clears on that.
        }
        self.limiter = Limiter::default();
        self.next_try_ms = now_ms;
        self.game = GameTracker::default();
        self.timeline = Timeline::default();
        self.note(false);
    }
}

// ------------------------------------------------------------- the thread

enum Cmd {
    /// Look at the settings now (a switch was flipped).
    Poke,
    /// Clear and close; answer when done.
    Shutdown(Sender<()>),
}

static CMD: OnceLock<Sender<Cmd>> = OnceLock::new();

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Starts the presence thread (once). `source` reads the app's state.
pub fn start_with(source: impl FnMut() -> Raw + Send + 'static, paths: Vec<String>) {
    let (tx, rx) = mpsc::channel();
    if CMD.set(tx).is_err() {
        return;
    }
    let _ = std::thread::Builder::new().name("lastshot-discord".into()).spawn(move || run(source, paths, rx));
}

fn run(mut source: impl FnMut() -> Raw, paths: Vec<String>, rx: Receiver<Cmd>) {
    let mut core = Core::new(paths);
    let began = std::time::Instant::now();
    loop {
        let raw = source();
        let clock = Clock { ms: began.elapsed().as_millis() as u64, unix: unix_now() };
        core.tick(&raw, clock);
        *STATUS.lock() = core.status.clone();
        match rx.recv_timeout(Duration::from_millis(1000)) {
            Ok(Cmd::Poke) | Err(RecvTimeoutError::Timeout) => {}
            Ok(Cmd::Shutdown(ack)) => {
                core.shut(clock.ms);
                *STATUS.lock() = Status::default();
                let _ = ack.send(());
                return;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

/// A setting changed: act on it now instead of at the next tick.
pub fn poke() {
    if let Some(tx) = CMD.get() {
        let _ = tx.send(Cmd::Poke);
    }
}

/// Quit: clears the status (waits at most half a second).
pub fn shutdown() {
    if let Some(tx) = CMD.get() {
        let (ack, done) = mpsc::channel();
        if tx.send(Cmd::Shutdown(ack)).is_ok() {
            let _ = done.recv_timeout(Duration::from_millis(500));
        }
    }
}

pub fn status() -> Status {
    STATUS.lock().clone()
}

// ------------------------------------------------- reading the app's state

/// Starts presence for the real app. Test copies stay off unless asked.
pub fn start(app: &tauri::AppHandle) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") && std::env::var("LASTSHOT_DISCORD_TEST").as_deref() != Ok("1") {
        return;
    }
    let app = app.clone();
    let mut fg = Foreground::default();
    start_with(
        move || {
            use tauri::Manager;
            let Some(state) = app.try_state::<crate::commands::AppState>() else {
                return Raw { prefs: Prefs { enabled: false, show_game: false, show_button: false, show_idle: false }, replay_on: false, recording: None, game_now: None, pro: false };
            };
            let (prefs, mapped) = {
                let s = state.settings.read();
                (
                    Prefs { enabled: s.discord_presence, show_game: s.discord_show_game, show_button: s.discord_show_button, show_idle: s.discord_show_idle },
                    s.profile_map.iter().map(|m| m.exe_name.to_ascii_lowercase()).collect::<Vec<_>>(),
                )
            };
            let enabled = prefs.enabled;
            Raw {
                prefs,
                replay_on: enabled && state.engine.is_running(),
                recording: if enabled { state.engine.recording_status().map(|r| Rec { paused: r.paused, seconds: r.seconds }) } else { None },
                game_now: if enabled { fg.game(&mapped) } else { None },
                pro: cfg!(any(feature = "pro", feature = "pro-cables", feature = "pro-board")),
            }
        },
        pipe::default_paths(),
    );
}

/// The game in front, cached by process so the process list is read only
/// when the foreground changes.
#[derive(Default)]
struct Foreground {
    pid: u32,
    exe: String,
}

impl Foreground {
    fn game(&mut self, mapped: &[String]) -> Option<String> {
        let pid = crate::appname::foreground_pid()?;
        if pid != self.pid {
            self.exe = crate::appname::snapshot_exe(pid).unwrap_or_default().to_ascii_lowercase();
            self.pid = pid;
        }
        if self.exe.is_empty() {
            return None;
        }
        let is_mapped = mapped.iter().any(|m| *m == self.exe);
        let exe = self.exe.clone();
        // The full-screen look is only needed for an app we do not know.
        let unknown = crate::appname::known_game(exe.trim_end_matches(".exe")).is_none() && !is_mapped;
        let fullscreen = unknown && !crate::appname::is_not_an_app(&exe) && front_fills_monitor();
        game_name(&exe, is_mapped, fullscreen, || crate::appname::app_name_for(pid, &exe))
    }
}

/// The window in front covers its whole monitor (taskbar too): a game in
/// borderless or exclusive full screen. A maximised window leaves the taskbar.
#[cfg(windows)]
fn front_fills_monitor() -> bool {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect};
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return false;
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return false;
        }
        let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(mon, &mut mi).as_bool() {
            return false;
        }
        let m = mi.rcMonitor;
        r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
    }
}

#[cfg(not(windows))]
fn front_fills_monitor() -> bool {
    false
}

// ------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_ON: Prefs = Prefs { enabled: true, show_game: true, show_button: true, show_idle: false };

    fn raw(replay: bool, rec: Option<Rec>, game: Option<&str>) -> Raw {
        Raw { prefs: ALL_ON, replay_on: replay, recording: rec, game_now: game.map(str::to_string), pro: false }
    }

    #[test]
    fn frames_round_trip() {
        let f = encode_frame(1, r#"{"a":1}"#);
        assert_eq!(&f[..8], &[1, 0, 0, 0, 7, 0, 0, 0]);
        let mut buf = f.clone();
        buf.extend_from_slice(&encode_frame(3, "{}")[..5]);
        assert_eq!(decode_frame(&mut buf), Decoded::Frame(1, r#"{"a":1}"#.into()));
        assert_eq!(decode_frame(&mut buf), Decoded::NeedMore);
        assert_eq!(buf.len(), 5);
        let mut tiny = vec![0u8; 4];
        assert_eq!(decode_frame(&mut tiny), Decoded::NeedMore);
        let mut huge = encode_frame(1, "x");
        huge[4..8].copy_from_slice(&(10_000_000u32).to_le_bytes());
        assert_eq!(decode_frame(&mut huge), Decoded::Bad);
    }

    #[test]
    fn states_map_to_words() {
        let v = view_of(&raw(true, None, Some("Roblox")), Some("Roblox")).unwrap();
        assert_eq!(lines(&v).0, "Clipping Roblox");
        let v = view_of(&raw(true, Some(Rec { paused: false, seconds: 5.0 }), Some("Roblox")), Some("Roblox")).unwrap();
        assert_eq!(lines(&v).0, "Recording Roblox");
        let v = view_of(&raw(true, Some(Rec { paused: true, seconds: 5.0 }), None), None).unwrap();
        assert_eq!(lines(&v), ("Recording".into(), Some("Paused".into())));
        let v = view_of(&raw(true, None, None), None).unwrap();
        assert_eq!(lines(&v), ("Instant replay on".into(), None));
        // Idle shows nothing unless asked.
        assert!(view_of(&raw(false, None, None), None).is_none());
        let mut r = raw(false, None, None);
        r.prefs.show_idle = true;
        assert_eq!(view_of(&r, None).unwrap().kind, Kind::Idle);
        // Off shows nothing at all.
        let mut r = raw(true, None, Some("Roblox"));
        r.prefs.enabled = false;
        assert!(view_of(&r, Some("Roblox")).is_none());
    }

    #[test]
    fn hiding_the_game_name_hides_it_everywhere() {
        let mut r = raw(true, None, Some("Valorant"));
        r.prefs.show_game = false;
        let v = view_of(&r, Some("Valorant")).unwrap();
        assert_eq!(v.game, None);
        let a = activity_json(&v, 100, &r.prefs, false).to_string();
        assert!(!a.contains("Valorant"));
    }

    #[test]
    fn activity_has_the_documented_shape() {
        let v = View { kind: Kind::Recording, game: Some("Roblox".into()) };
        let a = activity_json(&v, 1_700_000_000, &ALL_ON, false);
        assert_eq!(a["details"], "Recording Roblox");
        assert_eq!(a["timestamps"]["start"], 1_700_000_000u64);
        assert_eq!(a["assets"]["large_image"], "lastshot");
        assert_eq!(a["buttons"][0]["label"], "Get Lastshot");
        assert_eq!(a["buttons"][0]["url"], "https://github.com/5arpy/Lastshot/releases/latest");
        let mut p = ALL_ON;
        p.show_button = false;
        assert!(activity_json(&v, 1, &p, false).get("buttons").is_none());
        let pro = activity_json(&v, 1, &ALL_ON, true);
        assert!(pro.get("buttons").is_none());
        assert_eq!(pro["assets"]["large_text"], "Lastshot Pro");
        // Paused and idle count no time.
        let paused = View { kind: Kind::RecordingPaused, game: None };
        assert!(activity_json(&paused, 1, &ALL_ON, false).get("timestamps").is_none());
    }

    #[test]
    fn only_games_get_a_name() {
        let boom = || -> String { panic!("not asked for a name") };
        // Browsers and chats never, not even full screen or mapped.
        assert_eq!(game_name("chrome.exe", true, true, boom), None);
        assert_eq!(game_name("Discord.exe", false, true, boom), None);
        assert_eq!(game_name("explorer.exe", false, true, boom), None);
        assert_eq!(game_name("lastshot.exe", false, true, boom), None);
        // A plain window of an unknown app: nothing.
        assert_eq!(game_name("notepad2.exe", false, false, boom), None);
        // Known games by exe, no title involved.
        assert_eq!(game_name("RobloxPlayerBeta.exe", false, false, boom), Some("Roblox".into()));
        assert_eq!(game_name("cs2.exe", false, false, boom), Some("Counter-Strike 2".into()));
        // Roblox Studio is a tool, not a game.
        assert_eq!(game_name("RobloxStudioBeta.exe", false, true, boom), None);
        // Mapped or full-screen unknown apps use their description.
        assert_eq!(game_name("mygame.exe", true, false, || "My Game".into()), Some("My Game".into()));
        assert_eq!(game_name("mygame.exe", false, true, || "My Game".into()), Some("My Game".into()));
        assert_eq!(game_name("mygame.exe", false, true, || "  ".into()), None);
    }

    #[test]
    fn the_game_stays_while_alt_tabbing() {
        let mut t = GameTracker::default();
        assert_eq!(t.resolve(100, Some("Roblox".into())), Some("Roblox".into()));
        assert_eq!(t.resolve(110, None), Some("Roblox".into()));
        assert_eq!(t.resolve(100 + STICKY_SECS + 1, None), None);
        assert_eq!(t.resolve(100 + STICKY_SECS + 2, None), None);
    }

    #[test]
    fn timeline_counts_from_the_start_of_the_view() {
        let mut t = Timeline::default();
        let replay = View { kind: Kind::Replay, game: Some("A".into()) };
        assert_eq!(t.since(&replay, 1000, 0.0), 1000);
        assert_eq!(t.since(&replay, 1050, 0.0), 1000);
        // A recording that started 30 s ago.
        let rec = View { kind: Kind::Recording, game: Some("A".into()) };
        assert_eq!(t.since(&rec, 1100, 30.0), 1070);
        // The game name changing does not restart a recording's clock.
        let rec2 = View { kind: Kind::Recording, game: None };
        assert_eq!(t.since(&rec2, 1110, 40.0), 1070);
        // Resuming after a pause recounts from the length so far.
        let paused = View { kind: Kind::RecordingPaused, game: None };
        t.since(&paused, 1200, 90.0);
        assert_eq!(t.since(&rec2, 1260, 90.0), 1170);
    }

    #[test]
    fn updates_are_coalesced_and_rate_limited() {
        let mut l = Limiter::default();
        let a = Some(json!({"details": "a"}));
        let b = Some(json!({"details": "b"}));
        let c = Some(json!({"details": "c"}));
        assert!(l.take(0, &a));
        assert!(!l.take(100, &a), "same again is not sent");
        assert!(!l.take(1000, &b), "too soon: the newest wins later");
        assert!(l.take(3000, &b));
        assert!(l.take(6000, &c));
        assert!(l.take(9000, &a));
        // Four in the window: the fifth waits for the window to pass.
        assert!(!l.take(12_000, &b));
        assert!(l.take(20_001, &b));
        // Nothing to show and nothing sent yet: nothing to clear.
        let mut l = Limiter::default();
        assert!(!l.take(0, &None));
        assert!(l.take(5000, &a));
        assert!(l.take(9000, &None), "a clear goes through the same limiter");
    }

    #[cfg(windows)]
    mod fake_discord {
        use super::*;
        use std::os::windows::io::FromRawHandle;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
        use windows::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT};

        fn read_frame(f: &mut std::fs::File) -> Option<(u32, Value)> {
            let mut head = [0u8; 8];
            f.read_exact(&mut head).ok()?;
            let op = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
            let len = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
            let mut body = vec![0u8; len];
            f.read_exact(&mut body).ok()?;
            Some((op, serde_json::from_slice(&body).unwrap_or(Value::Null)))
        }

        #[test]
        fn handshake_activity_and_clear_against_a_fake_discord() {
            let name = format!(r"\\.\pipe\lastshot-discord-test-{}", std::process::id());
            let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            let handle = unsafe { CreateNamedPipeW(PCWSTR(wide.as_ptr()), PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, 8192, 8192, 0, None) };
            assert!(!handle.is_invalid());
            let raw_handle = handle.0 as usize;
            let (tx, rx) = mpsc::channel::<(u32, Value)>();
            let server = std::thread::spawn(move || {
                let mut f = unsafe { std::fs::File::from_raw_handle(raw_handle as _) };
                let h = windows::Win32::Foundation::HANDLE(raw_handle as _);
                unsafe {
                    let _ = ConnectNamedPipe(h, None);
                }
                let (op, hello) = read_frame(&mut f).unwrap();
                tx.send((op, hello)).unwrap();
                f.write_all(&encode_frame(OP_FRAME, r#"{"cmd":"DISPATCH","evt":"READY","data":{"v":1}}"#)).unwrap();
                // A ping must be answered.
                f.write_all(&encode_frame(OP_PING, r#"{"n":1}"#)).unwrap();
                while let Some(frame) = read_frame(&mut f) {
                    tx.send(frame).unwrap();
                }
            });

            let mut core = Core::new(vec![name]);
            let mut now = 0u64;
            let step = |core: &mut Core, r: &Raw, now: &mut u64| {
                core.tick(r, Clock { ms: *now, unix: 1_700_000_000 + *now / 1000 });
                *now += 3_500;
            };
            // Connect + handshake + first activity.
            step(&mut core, &raw(true, None, Some("Roblox")), &mut now);
            assert!(core.connected());
            let (op, hello) = rx.recv_timeout(Duration::from_secs(3)).unwrap();
            assert_eq!((op, hello["client_id"].as_str()), (OP_HANDSHAKE, Some(APP_ID)));
            // The pong for our ping, then SET_ACTIVITY (ticks pump the pipe).
            let mut got = Vec::new();
            for _ in 0..4 {
                step(&mut core, &raw(true, None, Some("Roblox")), &mut now);
                while let Ok(f) = rx.recv_timeout(Duration::from_millis(300)) {
                    got.push(f);
                }
                if got.iter().any(|(_, v)| v["cmd"] == "SET_ACTIVITY") {
                    break;
                }
            }
            assert!(got.iter().any(|(op, _)| *op == OP_PONG), "ping answered: {got:?}");
            let set = got.iter().find(|(_, v)| v["cmd"] == "SET_ACTIVITY").expect("SET_ACTIVITY sent");
            assert_eq!(set.1["args"]["activity"]["details"], "Clipping Roblox");
            assert_eq!(set.1["args"]["pid"], std::process::id());
            // Turning it off clears the activity.
            let mut off = raw(true, None, Some("Roblox"));
            off.prefs.enabled = false;
            step(&mut core, &off, &mut now);
            let clear = rx.recv_timeout(Duration::from_secs(3)).unwrap();
            assert!(clear.1["args"]["activity"].is_null());
            assert!(!core.connected());
            server.join().unwrap();
        }
    }

    #[test]
    fn a_missing_discord_is_quiet_and_retried_slowly() {
        let mut core = Core::new(vec![r"\\.\pipe\lastshot-no-such-pipe".into()]);
        core.tick(&raw(true, None, Some("Roblox")), Clock { ms: 0, unix: 1 });
        assert!(!core.connected());
        assert_eq!(core.next_try_ms, RETRY_MS);
        // The preview still says what friends would see.
        assert_eq!(core.status.details, "Clipping Roblox");
        assert!(core.status.enabled && !core.status.connected);
    }
}
