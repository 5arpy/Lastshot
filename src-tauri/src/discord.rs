//! Discord's card: while you play a game and Lastshot clips or records it,
//! your Discord profile shows the game ("Playing Valorant"), "Clipping with
//! Lastshot" under it ("Recording with Lastshot" while recording), the game's
//! icon with Lastshot's in its corner and the time since the game started.
//! With no game, nothing is sent unless Settings > Discord status > "Also show
//! Lastshot when no game runs" is on. A game that sends its own Discord card
//! keeps it alone, unless the second-card switch is on
//! (`game_detect::card_policy`, asked before every send).
//!
//! The parts, each with one job:
//! - `game_detect::current` finds the game (slice A), `discord_card::activity`
//!   builds the frame's words (slice B);
//! - `plan` (pure) says which card goes out now and under which pid: our card
//!   goes under the game's own pid, so Discord shows it as the game's and
//!   clears it by itself when the game quits;
//! - `Sends` (pure) paces the frames: a new card the tick it appears, again at
//!   5 s and 20 s, a clear always at once, never more than Discord's 5 per 20 s;
//! - `Core` owns the pipe: it tries `\\.\pipe\discord-ipc-0` .. `-9` until one
//!   says READY, logs Discord's reply to every frame (`discord echo:`) and
//!   falls back to Lastshot's own pid when Discord turns the game's pid down.
//!
//! Rules this module keeps:
//! - Own background thread, one tick a second. Nothing runs on the capture
//!   path, the UI thread or the hotkey thread (latency rules in CLAUDE.md).
//! - Discord not running is the normal case: a failed connect costs a few
//!   microseconds, repeats every 4 s and writes nothing to the log.
//! - No network, no account, no new crate: only the Discord app on this PC.
//! - Turning it off, quitting, or Discord closing clears the card.
//! - Hidden switches for a live check: `LASTSHOT_DISCORD_OFF=pid,now,again`
//!   (send under Lastshot's pid, wait instead of at once, no re-sends).
//! - Test copies (`LASTSHOT_TEST_INSTANCE=1`) never connect unless
//!   `LASTSHOT_DISCORD_TEST=1` asks for it.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};

use crate::discord_card::{self, View};
use crate::game_detect::{self, CardPolicy, GameNow};
use crate::settings::AwayMode;

/// Lastshot's Discord application (public id, not a secret).
pub const APP_ID: &str = "1577036021420400852";

/// How often a missing Discord is looked for (Discord started later: joined
/// within this and one tick, T11).
const RETRY_MS: u64 = 4_000;
/// After a connection broke (Discord restarting): look again sooner.
const RETRY_AFTER_LOSS_MS: u64 = 1_000;
/// Discord allows 5 updates per 20 s.
const MAX_PER_WINDOW: usize = 5;
const WINDOW_MS: u64 = 20_000;
/// Spacing between two versions of the same card (recording started, the
/// button switched): the newest wins.
const MIN_GAP_MS: u64 = 3_000;
/// The same card is sent again this long after it appeared (T5c): a game or
/// Discord that was still starting then has it too.
const AGAIN_AT_MS: [u64; 2] = [5_000, 20_000];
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


// -------------------------------------------------- the hidden switches

/// Switches for a live check, all on by default. `LASTSHOT_DISCORD_OFF` lists
/// the ones turned off: `pid` (send under Lastshot's pid, not the game's),
/// `now` (a new card waits the gap instead of going out at once), `again` (no
/// re-sends at 5 s and 20 s).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tweaks {
    pub game_pid: bool,
    pub at_once: bool,
    pub again: bool,
}

impl Default for Tweaks {
    fn default() -> Self {
        Tweaks { game_pid: true, at_once: true, again: true }
    }
}

impl Tweaks {
    pub fn parse(off: &str) -> Self {
        let has = |w: &str| off.split([',', ' ', ';']).any(|p| p.trim().eq_ignore_ascii_case(w));
        Tweaks { game_pid: !has("pid"), at_once: !has("now"), again: !has("again") }
    }

    /// Read once per run; logged once when set.
    fn from_env() -> Self {
        static T: OnceLock<Tweaks> = OnceLock::new();
        *T.get_or_init(|| match std::env::var("LASTSHOT_DISCORD_OFF") {
            Ok(v) if !v.trim().is_empty() => {
                let t = Tweaks::parse(&v);
                log::info!("[discord] hidden switches off: {v} ({t:?})");
                t
            }
            _ => Tweaks::default(),
        })
    }
}

// -------------------------------------------------------- what to show (pure)

/// The app's state for one tick.
#[derive(Debug, Clone)]
pub struct Raw {
    pub view: View,
    /// Settings: "Also show Lastshot when no game runs" (`discord_show_idle`).
    pub show_idle: bool,
    /// Settings: "Also show Lastshot's own card when a game shows its own".
    pub second_card: bool,
    pub game: Option<GameNow>,
    /// No keyboard, mouse or controller input for the user's away minutes
    /// (`discord_away_minutes`, 0 = off), and not recording (T69).
    pub away: bool,
    /// What the card does while `away` (the game's own choice, else the global one): Hide or Away.
    pub away_mode: AwayMode,
    /// The pid of the window in front now (0 = not known): Status says when
    /// the game shown is not in front but was the last one in front (T83).
    pub front_pid: u32,
}

impl Raw {
    pub fn off() -> Self {
        Raw {
            view: View { enabled: false, show_button: false, replay_on: false, recording: None, pro: false },
            show_idle: false,
            second_card: false,
            game: None,
            away: false,
            away_mode: AwayMode::Hide,
            front_pid: 0,
        }
    }
}

/// One card for Discord: the activity and the pid it goes out under.
#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub pid: u32,
    pub activity: Value,
    /// The record the frame is made from (`discord_card::frame(&record)` is
    /// `activity`): Status carries it, so the preview draws what Discord gets.
    pub record: discord_card::Card,
}

/// Which card goes out now, and a word for Settings why (or why none):
/// "ours", "second", "waiting" (second card, before the game's own is up or
/// 10 s passed), "none" (the game shows its own card), "off" (a game, but
/// Lastshot neither clips nor records it), "idle" (no game, the idle switch
/// on), "" (nothing).
pub fn plan(raw: &Raw, own_pid: u32, now_unix: u64, tweaks: Tweaks, refused_pid: Option<u32>) -> (Option<Card>, &'static str) {
    if !raw.view.enabled {
        return (None, "");
    }
    if let Some(g) = &raw.game {
        // Reading another app's card on the pipe is not possible from our
        // connection, so the game's own card counts as not seen up yet.
        let policy = game_detect::card_policy(g, raw.second_card, false, now_unix);
        let label = match policy {
            CardPolicy::Ours => "ours",
            CardPolicy::Second => "second",
            CardPolicy::SecondLater => "waiting",
            CardPolicy::None => "none",
        };
        let Some(mut pid) = game_detect::card_pid(policy, g.pid, own_pid) else { return (None, label) };
        // The user is away and chose to show nothing then (U8): no card.
        if raw.away && raw.away_mode == AwayMode::Hide {
            return (None, "away");
        }
        if policy == CardPolicy::Ours && (!tweaks.game_pid || refused_pid == Some(g.pid)) {
            pid = own_pid;
        }
        let game = discord_card::Game { name: &g.name, started_unix: g.started_unix, icon: g.icon.as_deref() };
        let record = discord_card::card_with_line(&raw.view, Some(&game), g.line.as_deref()).map(|r| away(r, raw.away));
        return match record.and_then(|r| Some((discord_card::frame(&r)?, r))) {
            Some((activity, record)) => (Some(Card { pid, activity, record }), label),
            None => (None, "off"),
        };
    }
    if !raw.show_idle {
        return (None, "");
    }
    if raw.away && raw.away_mode == AwayMode::Hide {
        return (None, "away");
    }
    // The card with no game (the user's opt-in): one record, one frame, the
    // same path as a game's card (T66, C11): no name, so Discord shows
    // Lastshot's own.
    let record = discord_card::idle_card(&raw.view).map(|r| away(r, raw.away));
    match record.and_then(|r| Some((discord_card::frame(&r)?, r))) {
        Some((activity, record)) => (Some(Card { pid: own_pid, activity, record }), "idle"),
        None => (None, ""),
    }
}

/// Why Lastshot's card is on or off for this game, in one sentence for
/// Status (T77), matching what `plan` sends under `label`: A's
/// `GameNow::card_why` for the user's mode and the verdict, and the words
/// for the second card and the verdict wait, so the words never say "on"
/// while nothing goes out (R33). "" when replay is off ("off" says why).
pub fn card_why(g: &GameNow, label: &str) -> String {
    let n = &g.name;
    let own = g.own_card.as_ref().is_some_and(|c| c.sends());
    match label {
        "second" => format!("{n}: shows its own card, and Lastshot's shows beside it (you turned on Also show Lastshot's own card when a game shows its own)"),
        "waiting" if own => format!("{n}: shows its own card; Lastshot's shows beside it once that card is up, at most {} s after the game started", game_detect::SECOND_CARD_AFTER_SECS),
        "ours" if g.mode == crate::settings::CardMode::Automatic && g.own_card.is_none() => format!("{n}: no card of its own found, so Lastshot's card is on"),
        "ours" | "none" | "waiting" => g.card_why(),
        _ => String::new(),
    }
}

/// What the card does for this game while the user is away: the game's own
/// choice, else the global one (Hide unless the user picked Away; Keep is only
/// ever per game).
pub fn away_mode_for(global: AwayMode, game: Option<&crate::settings::GameCard>) -> AwayMode {
    match game.map(|c| c.away) {
        Some(m) if m != AwayMode::Automatic => m,
        _ => if global == AwayMode::Away { AwayMode::Away } else { AwayMode::Hide },
    }
}

/// The user counts as away (U8): no input for the minutes (`idle`), not
/// recording, the game's choice is not Keep, and not watching something: an
/// app other than the game fills the screen (a full-screen video, a stream,
/// Lastshot's own viewer), where nobody touches the keys on purpose.
pub fn away_now(idle: bool, recording: bool, mode: AwayMode, other_app_fills_screen: bool) -> bool {
    idle && !recording && mode != AwayMode::Keep && !other_app_fills_screen
}

/// Sound from another app counts as being there: a video or music in a normal
/// window, nobody touching the keys. Read from the apps' audio-session peak
/// meters (no hook, no capture); the game's own sound (a lobby's music while
/// the user is gone) and Discord's (a voice channel) do not count.
pub fn heard(sessions: &[crate::audio_guard::win::Session], game_exe: Option<&str>) -> bool {
    sessions.iter().any(|s| {
        s.render
            && s.active
            && !s.mute
            && s.peak >= 0.01
            && !s.exe.eq_ignore_ascii_case("discord.exe")
            && !game_exe.is_some_and(|g| s.exe.eq_ignore_ascii_case(g))
    })
}

/// The card's second line while the user is away (T69).
pub const AWAY: &str = "Away";

/// The user has been away for the minutes they chose (T69): the card's second
/// line says so. `Raw::away` is never true while recording.
fn away(mut record: discord_card::Card, away: bool) -> discord_card::Card {
    if away {
        record.state = Some(AWAY.into());
    }
    record
}

// ------------------------------------------------------------ pacing (pure)

/// One frame to send: `activity` None clears the card under `pid`.
#[derive(Debug, Clone, PartialEq)]
pub struct Out {
    pub pid: u32,
    pub activity: Option<Value>,
    /// "set" (new card), "again" (re-send), "update" (new words), "clear".
    pub kind: &'static str,
}

/// What Discord has from us, and when frames went out.
#[derive(Debug, Default)]
pub struct Sends {
    shown: Option<Card>,
    sent: VecDeque<u64>,
    last_ms: Option<u64>,
    /// The last frame was an "again" re-send: a real change never waits the
    /// gap behind it.
    last_again: bool,
    since_ms: u64,
    again: usize,
}

impl Sends {
    pub fn shown(&self) -> Option<&Card> {
        self.shown.as_ref()
    }

    fn mark(&mut self, now: u64) {
        self.sent.push_back(now);
        self.last_ms = Some(now);
        self.last_again = false;
    }

    /// The frames for this tick. A card that is no longer wanted (or wanted
    /// under another pid) is cleared at once, always; a set leaves one place
    /// in the window free for that clear, so Discord's limit is never passed.
    pub fn step(&mut self, now: u64, wanted: Option<&Card>, t: Tweaks) -> Vec<Out> {
        while self.sent.front().is_some_and(|&s| now.saturating_sub(s) >= WINDOW_MS) {
            self.sent.pop_front();
        }
        let mut out = Vec::new();
        // No card wanted: one clear, at once, under the pid it went out under.
        if wanted.is_none() {
            if let Some(s) = self.shown.take() {
                out.push(Out { pid: s.pid, activity: None, kind: "clear" });
                self.mark(now);
            }
            return out;
        }
        let Some(w) = wanted else { return out };
        // Another game's card (or the same card under another pid): one frame
        // straight from the old card to the new one, never a clear first
        // (T50, F22): a clear between them showed Discord's plain card, or
        // nothing, for seconds. The new frame takes the old card's place (the
        // pc1 probe's SWITCH phase sends exactly this on the real pipe). No
        // room in Discord's window: the old card stays until there is, never
        // a gap.
        if let Some(s) = &self.shown {
            if s.pid != w.pid {
                let room = self.sent.len() + 1 < MAX_PER_WINDOW;
                if room {
                    out.push(Out { pid: w.pid, activity: Some(w.activity.clone()), kind: "switch" });
                    self.shown = Some(w.clone());
                    self.since_ms = now;
                    self.again = 0;
                    self.mark(now);
                }
                return out;
            }
        }
        // Discord keeps 5 frames per 20 s per app and drops the rest, so the
        // app paces itself: a set or a change leaves one place for a clear; a
        // re-send leaves two (a change and a clear), so it never pushes a real
        // change out. Changes that wait are merged: the next frame is always
        // the newest card.
        let room = self.sent.len() + 1 < MAX_PER_WINDOW;
        let room_again = self.sent.len() + 2 < MAX_PER_WINDOW;
        let gap_ok = self.last_again || self.last_ms.map_or(true, |l| now >= l + MIN_GAP_MS);
        match &self.shown {
            None => {
                if room && (t.at_once || gap_ok) {
                    out.push(Out { pid: w.pid, activity: Some(w.activity.clone()), kind: "set" });
                    self.shown = Some(w.clone());
                    self.since_ms = now;
                    self.again = 0;
                    self.mark(now);
                }
            }
            Some(s) if s.activity != w.activity => {
                if room && gap_ok {
                    out.push(Out { pid: w.pid, activity: Some(w.activity.clone()), kind: "update" });
                    self.shown = Some(w.clone());
                    self.mark(now);
                }
            }
            Some(_) => {
                if t.again && room_again && self.again < AGAIN_AT_MS.len() && now >= self.since_ms + AGAIN_AT_MS[self.again] {
                    out.push(Out { pid: w.pid, activity: Some(w.activity.clone()), kind: "again" });
                    // A late re-send (the window was full) counts for every time it passed.
                    while self.again < AGAIN_AT_MS.len() && now >= self.since_ms + AGAIN_AT_MS[self.again] {
                        self.again += 1;
                    }
                    self.mark(now);
                    self.last_again = true;
                }
            }
        }
        out
    }

    /// A new connection: Discord has nothing from us; the card goes out again
    /// at once. The window is kept (Discord counts per app).
    pub fn reset_connection(&mut self) {
        self.shown = None;
        self.last_ms = None;
        self.again = 0;
    }

    /// "Retry": the card Discord has is sent again (as an update, or one
    /// switch frame when it now goes under another pid), never a clear first,
    /// and within the same window (R19: never past Discord's 5 per 20 s).
    pub fn stale(&mut self) {
        if let Some(s) = self.shown.as_mut() {
            s.activity = Value::Null;
        }
    }
}

// -------------------------------------------------------------- the echo

pub(crate) fn q(v: &Value) -> String {
    if v.is_null() { "null".into() } else { v.to_string() }
}

/// One ECHO line from Discord's reply to a SET_ACTIVITY frame: what it kept
/// (`evt` null = accepted; "ERROR" = turned down, with its words).
pub fn echo_line(what: &str, r: &Value, extra: &str) -> String {
    let d = &r["data"];
    if r["evt"] != "ERROR" && d.is_object() {
        format!(
            "ECHO {what} evt {} name {} type {} details {} state {} large_text {} small_text {} start {} buttons {} {extra}",
            q(&r["evt"]), q(&d["name"]), q(&d["type"]), q(&d["details"]), q(&d["state"]),
            q(&d["assets"]["large_text"]), q(&d["assets"]["small_text"]), q(&d["timestamps"]["start"]),
            q(&d["buttons"]),
        )
    } else {
        format!("ECHO {what} evt {} data {} {extra}", q(&r["evt"]), q(d))
    }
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

    pub fn open(path: &str) -> Option<File> {
        OpenOptions::new().read(true).write(true).open(path).ok()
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
    pub fn open(_: &str) -> Option<File> {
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
    /// Tries each pipe until one is Discord (says READY): an old PTB or
    /// another app's pipe on discord-ipc-0 never hides the real one.
    fn connect(paths: &[String]) -> Option<Conn> {
        paths.iter().find_map(|p| {
            let mut c = Conn { file: pipe::open(p)?, buf: Vec::new(), nonce: 0 };
            c.handshake().ok().map(|_| c)
        })
    }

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

    /// Sends the card (None clears it) for process `pid`; returns the nonce
    /// ("lastshot-<n>", n counting up per connection: see `nonce_seq`).
    fn set_activity(&mut self, pid: u32, activity: &Option<Value>) -> Result<String, ConnErr> {
        self.nonce += 1;
        let nonce = format!("lastshot-{}", self.nonce);
        let msg = json!({
            "cmd": "SET_ACTIVITY",
            "args": { "pid": pid, "activity": activity },
            "nonce": nonce,
        });
        self.write_frame(OP_FRAME, &msg.to_string())?;
        Ok(nonce)
    }
}

/// The count in one of our nonces ("lastshot-7" -> 7); None for anything else.
fn nonce_seq(nonce: &str) -> Option<u64> {
    nonce.strip_prefix("lastshot-")?.parse().ok()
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
    /// Discord turned the last status down: its own words ("" = accepted).
    pub refused: String,
    /// A game is running; false = waiting for one.
    pub game: bool,
    /// Its name, for the Settings line ("Game found: Valorant").
    pub game_name: String,
    /// Its exe, so Settings can offer "Not a game".
    pub game_exe: String,
    /// The card's big picture now (the game's icon, else Lastshot's; "" = nothing shown).
    pub icon: String,
    /// The game's own icon is used (Lastshot's then sits in its corner).
    pub game_icon: bool,
    /// Games Lastshot learned by itself (how they played), for Settings.
    pub learned: Vec<String>,
    /// The game sends its own Discord card: false, or the words how that was found.
    pub own_card: Value,
    /// When the game started, unix seconds (0 = no game or not readable).
    pub started_unix: u64,
    /// Why it counts as a game, in words ("" = no game).
    pub why: String,
    /// Which card goes out (see `plan`): "ours", "second", "waiting", "none",
    /// "off", "idle" or "".
    pub card: String,
    /// The record Discord's frame is made from (None = nothing goes out): the
    /// preview draws exactly this (T66, C11; serde camelCase: name, details,
    /// state, start, largeImage, largeText, smallImage, smallText, button).
    pub record: Option<discord_card::Card>,
    /// Why Discord turned the card down, as a key Settings words: "pid" (it
    /// refused the game's pid; the card went under Lastshot's own), "payload"
    /// (it refused the card's contents, code 4000), "other", "" (accepted).
    pub refused_key: String,
    /// The user is away (T69): the card's second line says "Away".
    pub away: bool,
    /// Why Lastshot's card is on or off for this game, one sentence (T77,
    /// `card_why`): "Valorant: shows no details of its own, so Lastshot's
    /// card is on". "" with no game or when replay is off ("off" says it).
    pub card_why: String,
    /// The game shown is not in front: it was the last game in front and
    /// still runs, kept while another app is in front (T81, T83).
    pub last_front: bool,
}

static STATUS: Mutex<Status> = Mutex::new(Status {
    enabled: false,
    connected: false,
    details: String::new(),
    state: String::new(),
    refused: String::new(),
    game: false,
    game_name: String::new(),
    game_exe: String::new(),
    icon: String::new(),
    game_icon: false,
    learned: Vec::new(),
    own_card: Value::Bool(false),
    started_unix: 0,
    why: String::new(),
    card: String::new(),
    record: None,
    refused_key: String::new(),
    away: false,
    card_why: String::new(),
    last_front: false,
});

/// The games Lastshot learned, as Settings has them now (shown with the status).
static LEARNED: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub struct Core {
    paths: Vec<String>,
    conn: Option<Conn>,
    next_try_ms: u64,
    sends: Sends,
    log_state: Option<bool>,
    pub status: Status,
    /// Discord's last refusal, kept until a status is accepted.
    refused: String,
    /// The game pid Discord turned down: our card goes under our own pid then.
    refused_pid: Option<u32>,
    /// Discord's error code with the last refusal (4000 = the card's contents).
    refused_code: u64,
    own_pid: u32,
    tweaks: Tweaks,
    /// Frames sent and not answered yet: nonce -> (pid, kind).
    waiting: HashMap<String, (u32, &'static str)>,
    /// The game last seen in front: (pid, start), so a pid reused by another
    /// process after the game quit is never called "last in front" (R34).
    front_game: Option<(u32, u64)>,
    /// Every ECHO line (tests and the live probe).
    #[cfg(test)]
    pub echoes: Vec<String>,
}

impl Core {
    pub fn new(paths: Vec<String>) -> Self {
        Core {
            paths,
            conn: None,
            next_try_ms: 0,
            sends: Sends::default(),
            log_state: None,
            status: Status::default(),
            refused: String::new(),
            refused_pid: None,
            refused_code: 0,
            own_pid: std::process::id(),
            tweaks: Tweaks::from_env(),
            waiting: HashMap::new(),
            front_game: None,
            #[cfg(test)]
            echoes: Vec::new(),
        }
    }

    /// Discord answers every SET_ACTIVITY: one `discord echo:` log line per
    /// reply (they come only for our frames, which `Sends` caps at 5 per
    /// 20 s). An ERROR means it turned the card down: kept for Settings,
    /// logged as a warning once per new reason, and a game pid it refused is
    /// not used again for that game.
    fn read_replies(&mut self, bodies: Vec<String>) {
        for body in bodies {
            let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            if v["cmd"] != "SET_ACTIVITY" {
                continue;
            }
            let nonce = v["nonce"].as_str().unwrap_or("");
            let (pid, kind) = self.waiting.remove(nonce).unwrap_or((0, "reply"));
            // Discord answers in order: a frame older than this one that is
            // still waiting was dropped (Discord queues past its 5 per 20 s
            // per app, counted over every connection, and keeps only the
            // newest). Said once per frame, so a drop is never silent.
            if let Some(k) = nonce_seq(nonce) {
                let mut dropped: Vec<(u64, String)> = self.waiting.keys().filter_map(|n| nonce_seq(n).filter(|&s| s < k).map(|s| (s, n.clone()))).collect();
                dropped.sort();
                for (_, n) in dropped {
                    if let Some((p, kd)) = self.waiting.remove(&n) {
                        let line = format!("ECHO {kd} dropped by Discord (pid {p}): a newer frame was answered first (Discord's limit of 5 per 20 s per app)");
                        log::warn!("[discord] discord echo: {line}");
                        #[cfg(test)]
                        self.echoes.push(line);
                    }
                }
            }
            let line = echo_line(kind, &v, &format!("(pid {pid})"));
            log::info!("[discord] discord echo: {line}");
            #[cfg(test)]
            self.echoes.push(line);
            if v["evt"] == "ERROR" {
                let why = v["data"]["message"].as_str().unwrap_or("no reason given").to_string();
                if why != self.refused {
                    log::warn!("[discord] Discord refused the status: {why}");
                }
                self.refused = why;
                self.refused_code = v["data"]["code"].as_u64().unwrap_or(0);
                if kind != "clear" && pid != 0 && pid != self.own_pid {
                    self.refused_pid = Some(pid);
                }
            } else {
                self.refused.clear();
            }
        }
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
        self.waiting.clear();
        self.sends.reset_connection();
        self.next_try_ms = now_ms + RETRY_AFTER_LOSS_MS;
        self.note(false);
    }

    /// One look-and-act step.
    pub fn tick(&mut self, raw: &Raw, clock: Clock) {
        if !raw.view.enabled {
            self.shut(clock.ms);
            self.status = Status::default();
            return;
        }
        let game_pid = raw.game.as_ref().map(|g| g.pid);
        if self.refused_pid.is_some() && self.refused_pid != game_pid {
            self.refused_pid = None;
        }
        let (wanted, label) = plan(raw, self.own_pid, clock.unix, self.tweaks, self.refused_pid);

        if self.conn.is_none() && clock.ms >= self.next_try_ms {
            match Conn::connect(&self.paths) {
                Some(c) => {
                    self.sends.reset_connection();
                    self.waiting.clear();
                    self.refused.clear();
                    self.conn = Some(c);
                    self.note(true);
                }
                None => self.next_try_ms = clock.ms + RETRY_MS,
            }
        }
        if let Some(c) = self.conn.as_mut() {
            let (lost, bodies) = match c.pump() {
                Ok(b) => (false, b),
                Err(_) => (true, Vec::new()),
            };
            self.read_replies(bodies);
            let mut lost = lost;
            // A game not looked at yet (T48, at most 6 s): the card shown stays as
            // it is, never cleared for the wait (R17: no gap on a first switch).
            let looking = raw.game.as_ref().is_some_and(|g| g.own_card.is_none() && game_detect::card_policy(g, raw.second_card, false, clock.unix) == CardPolicy::SecondLater);
            if !lost && !looking {
                // A refusal just read moves our card to our own pid this tick.
                let wanted = if self.refused_pid.is_some() { plan(raw, self.own_pid, clock.unix, self.tweaks, self.refused_pid).0 } else { wanted.clone() };
                for o in self.sends.step(clock.ms, wanted.as_ref(), self.tweaks) {
                    match self.conn.as_mut().map(|c| c.set_activity(o.pid, &o.activity)) {
                        Some(Ok(n)) => {
                            if self.waiting.len() > 64 {
                                self.waiting.clear();
                            }
                            self.waiting.insert(n, (o.pid, o.kind));
                        }
                        _ => {
                            lost = true;
                            break;
                        }
                    }
                }
            }
            if lost {
                self.drop_conn(clock.ms);
            }
        }
        // Status reads the same record the frame is made from: the user's own
        // line, the name override and "Away" show in Settings as in Discord (R23).
        let record = wanted.as_ref().map(|c| c.record.clone());
        let details = record.as_ref().and_then(|r| r.details.clone()).unwrap_or_default();
        let state = record.as_ref().and_then(|r| r.state.clone()).unwrap_or_default();
        let assets = wanted.as_ref().map(|c| &c.activity["assets"]);
        let connected = self.conn.is_some();
        let refused_key = match (connected, self.refused.is_empty()) {
            (false, _) => "",
            (true, false) if self.refused_code == 4000 => "payload",
            (true, _) if self.refused_pid.is_some() => "pid",
            (true, false) => "other",
            (true, true) => "",
        };
        let g = raw.game.as_ref();
        let in_front = g.is_some_and(|g| raw.front_pid != 0 && g.pid == raw.front_pid);
        if in_front {
            self.front_game = g.map(|g| (g.pid, g.started_unix));
        }
        let last_front = !in_front && raw.front_pid != 0 && g.is_some_and(|g| self.front_game == Some((g.pid, g.started_unix)));
        self.status = Status {
            enabled: true,
            connected: self.conn.is_some(),
            details,
            state,
            refused: if self.conn.is_some() { self.refused.clone() } else { String::new() },
            game: g.is_some(),
            game_name: g.map(|g| g.name.clone()).unwrap_or_default(),
            game_exe: g.map(|g| g.exe.clone()).unwrap_or_default(),
            icon: assets.and_then(|a| a["large_image"].as_str()).unwrap_or("").to_string(),
            game_icon: assets.is_some_and(|a| a["small_image"].is_string()),
            learned: Vec::new(),
            own_card: match g.and_then(|g| g.own_card.as_ref()).filter(|c| c.sends()) {
                Some(c) => Value::String(c.words().unwrap_or_else(|| "It sends its own Discord card".into())),
                None => Value::Bool(false),
            },
            started_unix: g.map(|g| g.started_unix).unwrap_or(0),
            why: g.map(|g| g.why.words()).unwrap_or_default(),
            card: label.to_string(),
            away: raw.away,
            card_why: g.map(|g| card_why(g, label)).unwrap_or_default(),
            last_front,
            record,
            refused_key: refused_key.to_string(),
        };
    }

    /// "Retry" in Settings (T40): forget Discord's refusal and the refused
    /// game pid, and send the card again at the next tick, on the game's pid
    /// first. The pacing window is kept (Discord counts per app, R19), and a
    /// missing Discord is tried again at once.
    pub fn retry(&mut self) {
        self.refused.clear();
        self.refused_code = 0;
        self.refused_pid = None;
        self.sends.stale();
        self.next_try_ms = 0;
    }

    /// Clears the card (under whichever pid it went out) and closes the pipe
    /// (switch turned off, quit).
    pub fn shut(&mut self, now_ms: u64) {
        if let Some(mut c) = self.conn.take() {
            // The card under whichever pid it went out (the game's, R9).
            let pid = self.sends.shown().map_or(self.own_pid, |s| s.pid);
            let _ = c.set_activity(pid, &None);
            let _ = c.file.flush();
            // The pipe closes when `c` drops; Discord also clears on that.
        }
        self.sends = Sends::default();
        self.waiting.clear();
        self.next_try_ms = now_ms;
        self.refused.clear();
        self.refused_pid = None;
        self.note(false);
    }
}

// ------------------------------------------------------------- the thread

enum Cmd {
    /// Look at the settings now (a switch was flipped).
    Poke,
    /// "Retry" in Settings: forget Discord's refusal, send again now.
    Retry,
    /// Clear and close; answer when done.
    Shutdown(Sender<()>),
}

static CMD: OnceLock<Sender<Cmd>> = OnceLock::new();

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Starts the presence thread (once). `source` reads the app's state (once a
/// second); `look` is the cheap look every 250 ms (a change ticks at once).
pub fn start_with(source: impl FnMut() -> Raw + Send + 'static, look: impl FnMut() -> u64 + Send + 'static, paths: Vec<String>) {
    let (tx, rx) = mpsc::channel();
    if CMD.set(tx).is_err() {
        return;
    }
    let _ = std::thread::Builder::new().name("lastshot-discord".into()).spawn(move || run(source, look, paths, rx));
}

/// The full look (processes, settings, the card): once a second.
const TICK_MS: u64 = 1000;
/// The cheap look between ticks (the front window, the user away or not).
const LOOK_MS: u64 = 250;

/// When the next tick runs (pure, so a test drives it with a fake clock): a
/// tick every second, and at once (at the next 250 ms look) when the front
/// window changes or the user goes away or comes back, so a game brought to
/// the front gets its card in under a second (T55, I8) and "Away" goes the
/// moment the user is back (I10). Never more than one tick per look (R18):
/// the frames stay paced by `Sends`.
#[derive(Debug, Default)]
pub struct Pace {
    last_tick_ms: Option<u64>,
    seen: Option<u64>,
}

impl Pace {
    /// `moment`: what the cheap look saw (the front window and the away bit).
    pub fn due(&mut self, now_ms: u64, moment: u64) -> bool {
        let changed = self.seen.is_some_and(|s| s != moment);
        self.seen = Some(moment);
        let due = changed || self.last_tick_ms.map_or(true, |l| now_ms >= l + TICK_MS);
        if due {
            self.last_tick_ms = Some(now_ms);
        }
        due
    }
}

fn run(mut source: impl FnMut() -> Raw, mut look: impl FnMut() -> u64, paths: Vec<String>, rx: Receiver<Cmd>) {
    let mut core = Core::new(paths);
    let mut pace = Pace::default();
    let began = std::time::Instant::now();
    let now_ms = || began.elapsed().as_millis() as u64;
    loop {
        let ms = now_ms();
        if pace.due(ms, look()) {
            let raw = source();
            let clock = Clock { ms: now_ms(), unix: unix_now() };
            core.tick(&raw, clock);
            *STATUS.lock() = core.status.clone();
        }
        let cmd = rx.recv_timeout(Duration::from_millis(LOOK_MS));
        match cmd {
            Err(RecvTimeoutError::Timeout) => {}
            Ok(Cmd::Poke) => pace = Pace::default(),
            Ok(Cmd::Retry) => {
                core.retry();
                pace = Pace::default();
            }
            Ok(Cmd::Shutdown(ack)) => {
                core.shut(now_ms());
                *STATUS.lock() = Status::default();
                let _ = ack.send(());
                return;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

/// "Retry" in Settings (T40): Discord's refusal is forgotten and the card is
/// sent again now (on the game's pid first).
pub fn retry() {
    if let Some(tx) = CMD.get() {
        let _ = tx.send(Cmd::Retry);
    }
}

// ------------------------------------------------- the user away (T69)

/// How long since the user last used the keyboard, the mouse or a controller.
pub mod idle {
    use std::sync::Mutex;

    /// Milliseconds since the last keyboard or mouse input (Windows' own count).
    #[cfg(windows)]
    fn keys_and_mouse_ms() -> u64 {
        use windows::Win32::System::SystemInformation::GetTickCount;
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        let mut li = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        unsafe {
            if GetLastInputInfo(&mut li).as_bool() {
                GetTickCount().wrapping_sub(li.dwTime) as u64
            } else {
                0
            }
        }
    }
    #[cfg(not(windows))]
    fn keys_and_mouse_ms() -> u64 {
        0
    }

    #[repr(C)]
    #[derive(Default)]
    struct XState {
        packet: u32,
        pad: [u16; 6],
    }
    type GetState = unsafe extern "system" fn(u32, *mut XState) -> u32;

    /// XInput, loaded only when the away switch is on and the keyboard and
    /// mouse are idle (a controller player is never called away, R20).
    #[cfg(windows)]
    fn xinput() -> Option<GetState> {
        use std::sync::OnceLock;
        #[link(name = "kernel32")]
        extern "system" {
            fn LoadLibraryW(name: *const u16) -> isize;
            fn GetProcAddress(module: isize, name: *const u8) -> *const std::ffi::c_void;
        }
        static F: OnceLock<Option<usize>> = OnceLock::new();
        let f = *F.get_or_init(|| unsafe {
            for dll in ["xinput1_4.dll", "xinput9_1_0.dll"] {
                let w: Vec<u16> = dll.encode_utf16().chain([0]).collect();
                let m = LoadLibraryW(w.as_ptr());
                if m != 0 {
                    let p = GetProcAddress(m, b"XInputGetState\0".as_ptr());
                    if !p.is_null() {
                        return Some(p as usize);
                    }
                }
            }
            None
        });
        f.map(|p| unsafe { std::mem::transmute::<usize, GetState>(p) })
    }
    #[cfg(not(windows))]
    fn xinput() -> Option<GetState> {
        None
    }

    /// The controllers' packet numbers last seen, and when one last changed.
    struct Pads {
        packets: [Option<u32>; 4],
        changed_ms: u64,
        looked_ms: Option<u64>,
    }
    static PADS: Mutex<Pads> = Mutex::new(Pads { packets: [None; 4], changed_ms: 0, looked_ms: None });

    /// Folds one look at the controllers into the record: a packet number that
    /// moved, or a controller seen for the first time after a pause, counts
    /// as input now (never "Away" on a guess).
    fn pads_seen(p: &mut Pads, now_ms: u64, packets: [Option<u32>; 4]) {
        let fresh = p.looked_ms.map_or(true, |l| now_ms.saturating_sub(l) > 5_000);
        for (old, new) in p.packets.iter().zip(packets) {
            if new.is_some() && (new != *old || (fresh && old.is_none())) {
                p.changed_ms = now_ms;
            }
        }
        if fresh && packets.iter().any(Option::is_some) {
            p.changed_ms = now_ms;
        }
        p.packets = packets;
        p.looked_ms = Some(now_ms);
    }

    /// The user is away: no keyboard, mouse or controller input for `minutes`
    /// (0 = never). The controllers are read at most once a second and only
    /// once the keyboard and mouse have been idle that long.
    pub fn away(minutes: u32) -> bool {
        if minutes == 0 {
            return false;
        }
        static BEGAN: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        let now_ms = BEGAN.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64;
        let limit = minutes as u64 * 60_000;
        if keys_and_mouse_ms() < limit {
            return false;
        }
        let mut p = PADS.lock().unwrap_or_else(|e| e.into_inner());
        if p.looked_ms.map_or(true, |l| now_ms.saturating_sub(l) >= 1000) {
            let mut packets = [None; 4];
            if let Some(get) = xinput() {
                for (i, slot) in packets.iter_mut().enumerate() {
                    let mut s = XState::default();
                    if unsafe { get(i as u32, &mut s) } == 0 {
                        *slot = Some(s.packet);
                    }
                }
            }
            pads_seen(&mut p, now_ms, packets);
        }
        now_ms.saturating_sub(p.changed_ms) >= limit || p.packets.iter().all(Option::is_none) && p.changed_ms == 0
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_controller_in_use_is_never_away() {
            let mut p = Pads { packets: [None; 4], changed_ms: 0, looked_ms: None };
            // First look with a controller connected: counts as input now.
            pads_seen(&mut p, 600_000, [Some(7), None, None, None]);
            assert_eq!(p.changed_ms, 600_000);
            // Its packet moves: input again.
            pads_seen(&mut p, 601_000, [Some(9), None, None, None]);
            assert_eq!(p.changed_ms, 601_000);
            // Still: no change, so the minutes run from the last move.
            pads_seen(&mut p, 602_000, [Some(9), None, None, None]);
            assert_eq!(p.changed_ms, 601_000);
            // No controller at all: nothing moves.
            let mut q = Pads { packets: [None; 4], changed_ms: 0, looked_ms: None };
            pads_seen(&mut q, 600_000, [None; 4]);
            assert_eq!(q.changed_ms, 0);
        }
    }
}

/// The front window, for the cheap look between ticks.
#[cfg(windows)]
fn front_window() -> u64 {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe { GetForegroundWindow().0 as usize as u64 }
}
#[cfg(not(windows))]
fn front_window() -> u64 {
    0
}

/// The pid of the window in front (0 = none or not readable).
#[cfg(windows)]
fn front_pid() -> u32 {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid)) };
    pid
}
#[cfg(not(windows))]
fn front_pid() -> u32 {
    0
}

// ------------------------------------------ Discord streaming (Go Live, T71)

/// Discord is capturing the screen now (a Go Live or screen share): Windows
/// records every app that uses screen capture under CapabilityAccessManager,
/// with LastUsedTimeStop 0 while it captures. Read when a notification is
/// about to show and once a tick (a few registry keys).
pub fn streaming() -> bool {
    #[cfg(windows)]
    {
        reg::capturing_apps().iter().any(|name| name.to_ascii_lowercase().contains("discord"))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
pub mod reg {
    //! The few registry reads `streaming` needs (advapi32, always present).
    const HKCU: isize = 0x8000_0001u32 as i32 as isize;
    const KEY_READ: u32 = 0x20019;
    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(key: isize, sub: *const u16, opts: u32, sam: u32, out: *mut isize) -> i32;
        fn RegEnumKeyExW(key: isize, index: u32, name: *mut u16, len: *mut u32, r: *mut u32, class: *mut u16, class_len: *mut u32, time: *mut u64) -> i32;
        fn RegQueryValueExW(key: isize, name: *const u16, r: *mut u32, kind: *mut u32, data: *mut u8, len: *mut u32) -> i32;
        fn RegCloseKey(key: isize) -> i32;
    }
    fn w(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }
    struct Key(isize);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }
    fn open(parent: isize, sub: &str) -> Option<Key> {
        let mut k = 0isize;
        (unsafe { RegOpenKeyExW(parent, w(sub).as_ptr(), 0, KEY_READ, &mut k) } == 0).then(|| Key(k))
    }
    fn subkeys(k: &Key) -> Vec<String> {
        let mut out = Vec::new();
        for i in 0..4096u32 {
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let r = unsafe { RegEnumKeyExW(k.0, i, buf.as_mut_ptr(), &mut len, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
            if r != 0 {
                break;
            }
            out.push(String::from_utf16_lossy(&buf[..len as usize]));
        }
        out
    }
    fn qword(k: &Key, name: &str) -> Option<u64> {
        let mut v = 0u64;
        let mut len = 8u32;
        let mut kind = 0u32;
        let r = unsafe { RegQueryValueExW(k.0, w(name).as_ptr(), std::ptr::null_mut(), &mut kind, &mut v as *mut u64 as *mut u8, &mut len) };
        (r == 0 && kind == 11).then_some(v)
    }

    /// Every app capturing the screen right now (the entry's name: a packaged
    /// app's family name, or a NonPackaged exe path with '#' for '\').
    pub fn capturing_apps() -> Vec<String> {
        let mut out = Vec::new();
        let base = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore";
        for cap in ["graphicsCaptureProgrammatic", "graphicsCaptureWithoutBorder"] {
            for sub in [format!(r"{base}\{cap}"), format!(r"{base}\{cap}\NonPackaged")] {
                let Some(k) = open(HKCU, &sub) else { continue };
                for name in subkeys(&k) {
                    if name == "NonPackaged" {
                        continue;
                    }
                    let Some(app) = open(k.0, &name) else { continue };
                    if qword(&app, "LastUsedTimeStart").is_some_and(|s| s > 0) && qword(&app, "LastUsedTimeStop") == Some(0) {
                        out.push(name);
                    }
                }
            }
        }
        out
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
    let mut s = STATUS.lock().clone();
    s.learned = LEARNED.lock().clone();
    s
}

// ------------------------------------------------- reading the app's state

/// Starts presence for the real app. Test copies stay off unless asked.
pub fn start(app: &tauri::AppHandle) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") && std::env::var("LASTSHOT_DISCORD_TEST").as_deref() != Ok("1") {
        return;
    }
    let app = app.clone();
    let look_app = app.clone();
    let mut was_streaming = false;
    start_with(
        move || {
            use tauri::Manager;
            let Some(state) = app.try_state::<crate::commands::AppState>() else { return Raw::off() };
            // Games learned before 2026-12-04 15:00 came from a faulty rule (a
            // cursor hidden while typing): cleared once.
            if state.settings.read().discord_learned_v < 2 {
                let mut s = state.settings.write();
                s.discord_learned.clear();
                s.discord_learned_v = 2;
                let _ = s.save();
            }
            // A Go Live just ended: the notifications held while it ran show
            // now (T71; `toast::hold_reason` holds them while it runs).
            let quiet = state.settings.read().discord_hide_toasts_streaming;
            let streaming_now = quiet && streaming();
            if was_streaming && !streaming_now {
                log::info!("[discord] Discord stopped streaming: held notifications show now");
                crate::toast::show_held(&app);
            } else if crate::toast::has_held() && crate::toast::hold_reason(&app).is_none() {
                // Whatever ended the wait (a recording too), what waited shows
                // within a second: never left behind (`show_held` keeps them
                // while a reason still holds).
                crate::toast::show_held(&app);
            } else if streaming_now && !was_streaming {
                log::info!("[discord] Discord is streaming the screen: notifications wait until it ends");
            }
            was_streaming = streaming_now;
            let (enabled, show_button, show_idle, second_card, away_minutes, lists) = {
                let s = state.settings.read();
                (
                    s.discord_presence,
                    s.discord_show_button,
                    s.discord_show_idle,
                    s.discord_second_card,
                    s.discord_away_minutes,
                    // Only the user's Discord lists: a capture profile on
                    // chrome.exe must never make the browser a game.
                    game_detect::Lists::new(s.discord_games.clone(), s.discord_learned.clone(), s.discord_not_games.clone()).with_cards(s.discord_game_cards.clone()),
                )
            };
            let game = if enabled { game_detect::current(&lists) } else { None };
            // A new game learned from how it played: kept in Settings (saved
            // only when it is new), so it is found from now on, behind other
            // windows and after a restart too.
            if let Some(exe) = game_detect::take_learned() {
                let mut s = state.settings.write();
                let known = |l: &[String]| l.iter().any(|e| e.eq_ignore_ascii_case(&exe));
                if !known(&s.discord_learned) && !known(&s.discord_games) && !known(&s.discord_not_games) {
                    let mut v = std::mem::take(&mut s.discord_learned);
                    v.push(exe.clone());
                    s.discord_learned = game_detect::exe_list(v);
                    if let Err(e) = s.save() {
                        log::warn!("[discord] could not save the learned game {exe}: {e}");
                    }
                    log::info!("[discord] learned a game from how it plays: {exe}");
                }
            }
            *LEARNED.lock() = state.settings.read().discord_learned.clone();
            let recording = if enabled { state.engine.recording_status().map(|r| r.paused) } else { None };
            // A profile from before the away rule was on by default: moved once.
            if state.settings.read().discord_away_v < 1 {
                let mut s = state.settings.write();
                if s.discord_away_minutes == 0 {
                    s.discord_away_minutes = 10;
                    s.discord_away_mode = AwayMode::Hide;
                } else {
                    s.discord_away_mode = AwayMode::Away;
                }
                s.discord_away_v = 1;
                let _ = s.save();
            }
            let (global_mode, game_card) = {
                let s = state.settings.read();
                let exe = game.as_ref().map(|g| g.exe.to_ascii_lowercase());
                (s.discord_away_mode, exe.and_then(|e| lists.tweak(&e).cloned()))
            };
            let away_mode = away_mode_for(global_mode, game_card.as_ref());
            let front = if enabled { front_pid() } else { 0 };
            let idle_now = enabled && idle::away(away_minutes);
            // Another app than the game fills the screen: watching, not away.
            // Sound from another app is the same: watching or listening (only read once idle).
            let watching = idle_now
                && ((game.as_ref().map_or(true, |g| g.pid != front) && crate::frames::fullscreen_app().is_some())
                    || heard(&crate::audio_guard::win::sessions(true), game.as_ref().map(|g| g.exe.as_str())));
            Raw {
                view: View {
                    enabled,
                    show_button,
                    replay_on: enabled && state.engine.is_running(),
                    recording,
                    pro: cfg!(any(feature = "pro", feature = "pro-cables", feature = "pro-board")),
                },
                show_idle,
                second_card,
                game,
                // Never "Away" while recording (I10).
                away: away_now(idle_now, recording.is_some(), away_mode, watching),
                away_mode,
                front_pid: front,
            }
        },
        // The cheap look every 250 ms: the front window (a game brought to
        // the front gets its card in under a second) and the away bit (back
        // at the next look). Never reads processes.
        move || {
            use tauri::Manager;
            let minutes = look_app.try_state::<crate::commands::AppState>().map_or(0, |s| {
                let s = s.settings.read();
                if s.discord_presence { s.discord_away_minutes } else { 0 }
            });
            front_window() ^ ((idle::away(minutes) as u64) << 63)
        },
        pipe::default_paths(),
    );
}

#[cfg(test)]
#[path = "discord_tests.rs"]
pub(crate) mod tests;
