//! The card friends see in Discord, in the user's words (pure).
//!
//! The user (2026-12-04): "game open shows playing <game name> and under it
//! says clipping with lastshot", the game's icon with Lastshot's in the corner
//! (bottom right), the time since the game started, and nothing else, ever:
//! no card without a game, never "Lastshot" as the card's name.
//!
//! One record makes the frame (U5): `card` (a game's) and `idle_card` (no
//! game, the user's opt-in) fill a `Card`, and `frame` is the only place a
//! SET_ACTIVITY activity object is made from it; `activity` = `frame(card)`.
//! discord.rs sends what it returns (`None` = clear) and the Settings preview
//! draws the same words (`CLIPPING`, `RECORDING`, `PAUSED`, `SMALL_TEXT*`), so
//! the two can never say different things.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The line under the game while instant replay runs (the user's words).
pub const CLIPPING: &str = "Clipping with Lastshot";
/// The line under the game while a recording runs.
pub const RECORDING: &str = "Recording with Lastshot";
/// The second line while a recording is paused.
pub const PAUSED: &str = "Paused";
/// The second line while a recording is paused under the user's own line for
/// the game (T67): "Paused" alone would not say what is paused.
pub const RECORDING_PAUSED: &str = "Recording with Lastshot, paused";
/// Lastshot's icon in the game icon's corner: its hover text.
pub const SMALL_TEXT: &str = "Lastshot";
pub const SMALL_TEXT_PRO: &str = "Lastshot Pro";
/// The one button (free edition, when the user turned it on).
pub const BUTTON_LABEL: &str = "Get Lastshot";
pub const DOWNLOAD_URL: &str = "https://github.com/5arpy/Lastshot/releases/latest";
/// Lastshot's image key in its Discord application.
pub const LASTSHOT_IMAGE: &str = crate::discord_icons::LASTSHOT_ICON;

/// Discord's bounds for an activity's texts, in characters.
const MIN_TEXT: usize = 2;
const MAX_TEXT: usize = 128;
/// Discord's bound for an image key or address.
const MAX_IMAGE: usize = 256;
/// Pads a one-letter game name up to Discord's two characters without a
/// visible mark (Braille pattern blank: Discord does not trim it).
const PAD: char = '\u{2800}';

/// What Lastshot is doing now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Doing {
    /// Instant replay is running: "Clipping with Lastshot".
    Clipping,
    /// A recording runs: "Recording with Lastshot".
    Recording,
    /// A recording is paused: "Recording with Lastshot" / "Paused".
    RecordingPaused,
}

/// Lastshot's side of the card, taken every tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct View {
    /// Settings > Discord status > Show my game in Discord.
    pub enabled: bool,
    /// Settings > Discord status > the "Get Lastshot" button.
    pub show_button: bool,
    pub replay_on: bool,
    /// `Some(paused)` while a recording runs.
    pub recording: Option<bool>,
    /// Pro edition: "Lastshot Pro" in the corner, no download button.
    pub pro: bool,
}

impl View {
    /// What Lastshot is doing; `None` when it neither clips nor records (then
    /// "Clipping with Lastshot" would be untrue, so nothing is shown).
    pub fn doing(&self) -> Option<Doing> {
        match self.recording {
            Some(true) => Some(Doing::RecordingPaused),
            Some(false) => Some(Doing::Recording),
            None if self.replay_on => Some(Doing::Clipping),
            None => None,
        }
    }
}

/// The game being played, as game detection found it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Game<'a> {
    /// Its real name, as written ("Aiming.Pro", never "Aimingpro").
    pub name: &'a str,
    /// When its process started (unix seconds; 0 = not known).
    pub started_unix: u64,
    /// Its icon: an image key or an https address (None = none found).
    pub icon: Option<&'a str>,
}

/// The no-game card's lines. Discord already shows "Lastshot" as its title, so
/// these say what Lastshot is doing, never "... with Lastshot".
pub const IDLE_CLIPPING: &str = "Replay on, ready to clip";
pub const IDLE_RECORDING: &str = "Recording";

/// The two lines of the no-game card: (details, state).
pub fn idle_lines(doing: Doing) -> (&'static str, Option<&'static str>) {
    match doing {
        Doing::Clipping => (IDLE_CLIPPING, None),
        Doing::Recording => (IDLE_RECORDING, None),
        Doing::RecordingPaused => (IDLE_RECORDING, Some(PAUSED)),
    }
}

/// The two lines under the game's name: (details, state).
pub fn lines(doing: Doing) -> (&'static str, Option<&'static str>) {
    match doing {
        Doing::Clipping => (CLIPPING, None),
        Doing::Recording => (RECORDING, None),
        Doing::RecordingPaused => (RECORDING, Some(PAUSED)),
    }
}

/// The two lines under the game's name when the user set their own line for
/// this game (T67, Settings > Discord status > the game's row): their line
/// replaces "Clipping with Lastshot"; while a recording runs the second line
/// still says so ("Recording with Lastshot", or "..., paused"), so their line
/// never hides what Lastshot does. A line that is blank after cleaning, or is
/// the default line itself, gives the default lines (`lines`).
pub fn lines_with(doing: Doing, own: Option<&str>) -> (String, Option<String>) {
    let own = own.and_then(text).filter(|l| l.trim_end_matches(PAD).to_lowercase() != CLIPPING.to_lowercase());
    match own {
        None => {
            let (d, s) = lines(doing);
            (d.to_string(), s.map(Into::into))
        }
        Some(l) => (
            l,
            match doing {
                Doing::Clipping => None,
                Doing::Recording => Some(RECORDING.into()),
                Doing::RecordingPaused => Some(RECORDING_PAUSED.into()),
            },
        ),
    }
}

/// A text as Discord shows it: control characters gone, trimmed, at most 128
/// characters, at least 2 (padded invisibly). `None` when nothing is left.
fn text(s: &str) -> Option<String> {
    let clean: String = s.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(MAX_TEXT).collect();
    let clean = clean.trim_end();
    match clean.chars().count() {
        0 => None,
        n if n < MIN_TEXT => Some(format!("{clean}{PAD}")),
        _ => Some(clean.to_string()),
    }
}

/// The game's name as the card shows it: trimmed, control characters gone,
/// at most 128 characters, at least 2 (padded invisibly). `None` when nothing
/// is left or the "game" is Lastshot itself (never a card named Lastshot).
pub fn card_name(name: &str) -> Option<String> {
    let clean = text(name)?;
    let l = clean.to_lowercase();
    if l == "lastshot" || l.starts_with("lastshot ") || l.starts_with("lastshot.") {
        return None;
    }
    Some(clean)
}

/// The icon Discord can take: an image key of Lastshot's application or an
/// https address, within Discord's length.
fn usable_icon(icon: Option<&str>) -> Option<&str> {
    let i = icon?.trim();
    if i.is_empty() || i.len() > MAX_IMAGE || i.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    if i.contains("://") && !i.starts_with("https://") {
        return None;
    }
    Some(i)
}

/// The card's one button.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Button {
    pub label: String,
    pub url: String,
}

/// One record makes the frame (U5): every card Lastshot sends (the game's,
/// the no-game card, later the user's own fully custom card) is first this
/// record, and `frame` is the only place that turns a record into Discord's
/// activity, with Discord's bounds on every field. The Settings preview can
/// draw the same record (it is serde, camelCase), so what friends see and
/// what the preview shows come from one value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Card {
    /// The title: "Playing <name>". `None` = Discord shows the application's
    /// own name (Lastshot).
    pub name: Option<String>,
    /// The first line under the title.
    pub details: Option<String>,
    /// The second line.
    pub state: Option<String>,
    /// The green timer's start (unix seconds); 0 = no timer.
    pub start: u64,
    /// The big picture: an image key or an https address.
    pub large_image: Option<String>,
    pub large_text: Option<String>,
    /// The small picture in the big one's bottom-right corner.
    pub small_image: Option<String>,
    pub small_text: Option<String>,
    pub button: Option<Button>,
}

fn button(view: &View) -> Option<Button> {
    (view.show_button && !view.pro).then(|| Button { label: BUTTON_LABEL.into(), url: DOWNLOAD_URL.into() })
}

fn corner_text(view: &View) -> &'static str {
    if view.pro {
        SMALL_TEXT_PRO
    } else {
        SMALL_TEXT
    }
}

/// The game's card for this moment; `None` = show nothing (clear).
///
/// Shown only while a game runs and Lastshot clips or records it: name = the
/// game (the member line reads "Playing <game>"), details "Clipping with
/// Lastshot" (or "Recording with Lastshot"), the time since the game's
/// process started, the game's icon with Lastshot's small in its corner.
pub fn card(view: &View, game: Option<&Game>) -> Option<Card> {
    card_with_line(view, game, None)
}

/// The game's card with the user's own line for this game (T67, `GameNow.line`;
/// `None` = "Clipping with Lastshot"). The line never brings a card back when
/// Lastshot neither clips nor records (T2, T24), and the name rules stay
/// (`card_name`: a game renamed to "Lastshot" still shows nothing).
pub fn card_with_line(view: &View, game: Option<&Game>, line: Option<&str>) -> Option<Card> {
    if !view.enabled {
        return None;
    }
    let game = game?;
    let doing = view.doing()?;
    let name = card_name(game.name)?;
    let (details, state) = lines_with(doing, line);
    let (large_image, small_image, small_text) = match usable_icon(game.icon) {
        // The game's icon, Lastshot's in its bottom-right corner.
        Some(icon) => (icon.to_string(), Some(LASTSHOT_IMAGE.to_string()), Some(corner_text(view).to_string())),
        // No icon of the game: Lastshot's alone, its hover text the game.
        None => (LASTSHOT_IMAGE.to_string(), None, None),
    };
    Some(Card {
        name: Some(name.clone()),
        details: Some(details),
        state,
        // The time since the game started, never our own view's time.
        start: game.started_unix,
        large_image: Some(large_image),
        large_text: Some(name),
        small_image,
        small_text,
        button: button(view),
    })
}

/// The card with no game (the user's opt-in "also show Lastshot when no game
/// runs"): no name, so Discord shows Lastshot's own; the same lines, picture
/// and button as a game's card. `None` when Lastshot neither clips nor records.
pub fn idle_card(view: &View) -> Option<Card> {
    if !view.enabled {
        return None;
    }
    let (details, state) = idle_lines(view.doing()?);
    Some(Card {
        details: Some(details.into()),
        state: state.map(Into::into),
        large_image: Some(LASTSHOT_IMAGE.into()),
        large_text: Some(corner_text(view).into()),
        button: button(view),
        ..Card::default()
    })
}

/// The SET_ACTIVITY activity a record makes, with Discord's bounds on every
/// field: texts cleaned and within 2-128 characters (empty ones left out),
/// pictures only as image keys or https addresses (a corner picture without
/// a big one becomes the big one), the button only with a label and an https
/// address. `None` = the record shows nothing (no title and no line).
pub fn frame(card: &Card) -> Option<Value> {
    let name = card.name.as_deref().and_then(text);
    let details = card.details.as_deref().and_then(text);
    let state = card.state.as_deref().and_then(text);
    if name.is_none() && details.is_none() && state.is_none() {
        return None;
    }
    let mut large = usable_icon(card.large_image.as_deref()).map(|i| (i, card.large_text.as_deref().and_then(text)));
    let mut small = usable_icon(card.small_image.as_deref()).map(|i| (i, card.small_text.as_deref().and_then(text)));
    if large.is_none() {
        large = small.take();
    }
    let mut assets = serde_json::Map::new();
    for (key, pic) in [("large", large), ("small", small)] {
        if let Some((image, hover)) = pic {
            assets.insert(format!("{key}_image"), json!(image));
            if let Some(h) = hover {
                assets.insert(format!("{key}_text"), json!(h));
            }
        }
    }
    let mut a = json!({ "type": 0 });
    if let Some(n) = name {
        a["name"] = json!(n);
        // The member line reads the card's name ("Playing <game>").
        a["status_display_type"] = json!(0);
    }
    if let Some(d) = details {
        a["details"] = json!(d);
    }
    if let Some(s) = state {
        a["state"] = json!(s);
    }
    if !assets.is_empty() {
        a["assets"] = Value::Object(assets);
    }
    // Not known: no timer rather than a wrong one.
    if card.start > 0 {
        a["timestamps"] = json!({ "start": card.start });
    }
    if let Some(b) = &card.button {
        let url = b.url.trim();
        if let Some(label) = text(&b.label) {
            if url.starts_with("https://") && !url.chars().any(|c| c.is_whitespace() || c.is_control()) {
                a["buttons"] = json!([{ "label": label, "url": url }]);
            }
        }
    }
    Some(a)
}

/// The game's SET_ACTIVITY activity for this moment; `None` = show nothing
/// (clear). The game's record (`card`) through the one `frame`.
pub fn activity(view: &View, game: Option<&Game>) -> Option<Value> {
    frame(&card(view, game)?)
}

/// `activity` with the user's own line for the game (T67): what the sender
/// calls with `GameNow.line`.
pub fn activity_with_line(view: &View, game: Option<&Game>, line: Option<&str>) -> Option<Value> {
    frame(&card_with_line(view, game, line)?)
}

/// The outcome probe: the card's frame on Discord's real pipe and Discord's
/// reply to it, one `ECHO` line per frame. A stand-in process plays the game
/// (its pid and its start go into the frame); when it quits the card is
/// cleared and the time from its exit to Discord's reply is printed.
/// Run on a PC with Discord: `cargo test --release --lib -- --ignored discord_echo_live --nocapture`.
#[cfg(all(test, windows))]
mod echo {
    use super::*;
    use crate::discord::{decode_frame, echo_line, encode_frame, q, Decoded, APP_ID, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};
    use std::io::{Read, Write};
    use std::time::{Duration, Instant};

    /// When a process started, unix seconds (0 = not readable).
    pub fn started_unix(pid: u32) -> u64 {
        use windows::Win32::Foundation::{CloseHandle, FILETIME};
        use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
            let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u).is_ok();
            let _ = CloseHandle(h);
            if !ok {
                return 0;
            }
            let t = ((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64;
            t.saturating_sub(116_444_736_000_000_000) / 10_000_000
        }
    }

    fn read_frame(f: &mut std::fs::File, buf: &mut Vec<u8>) -> Option<(u32, Value)> {
        let mut chunk = [0u8; 8192];
        loop {
            match decode_frame(buf) {
                Decoded::Frame(op, body) => return Some((op, serde_json::from_str(&body).unwrap_or(Value::Null))),
                Decoded::Bad => return None,
                Decoded::NeedMore => {}
            }
            let n = f.read(&mut chunk).ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
    }

    /// Reads until the reply to `nonce`, answering pings on the way.
    fn reply(f: &mut std::fs::File, buf: &mut Vec<u8>, nonce: &str) -> Option<Value> {
        loop {
            let (op, v) = read_frame(f, buf)?;
            match op {
                OP_PING => {
                    let _ = f.write_all(&encode_frame(OP_PONG, &v.to_string()));
                }
                OP_CLOSE => return Some(v),
                OP_FRAME if v["nonce"] == nonce => return Some(v),
                _ => {}
            }
        }
    }

    /// Connects, sets the card for `game` as process `pid`, waits until
    /// `quit` says the stand-in is gone, clears, and returns the ECHO lines.
    pub fn run(pipes: &[String], view: &View, game: &Game, pid: u32, mut quit: impl FnMut() -> bool) -> Vec<String> {
        let mut out = Vec::new();
        let Some((name, mut f)) = pipes.iter().find_map(|p| std::fs::OpenOptions::new().read(true).write(true).open(p).ok().map(|f| (p.clone(), f))) else {
            out.push("ECHO no-discord: no discord-ipc pipe opened".into());
            return out;
        };
        let mut buf = Vec::new();
        f.write_all(&encode_frame(OP_HANDSHAKE, &json!({ "v": 1, "client_id": APP_ID }).to_string())).unwrap();
        let ready = read_frame(&mut f, &mut buf);
        out.push(format!("ECHO ready pipe {} evt {}", name.rsplit('\\').next().unwrap_or(""), ready.map(|(_, v)| q(&v["evt"])).unwrap_or("none".into())));
        let frame = activity(view, Some(game));
        out.push(format!("ECHO frame {}", q(frame.as_ref().unwrap_or(&Value::Null))));
        let send = |f: &mut std::fs::File, n: &str, a: Value| {
            let cmd = json!({ "cmd": "SET_ACTIVITY", "args": { "pid": pid, "activity": a }, "nonce": n });
            f.write_all(&encode_frame(OP_FRAME, &cmd.to_string())).unwrap();
        };
        send(&mut f, "echo-set", frame.unwrap_or(Value::Null));
        match reply(&mut f, &mut buf, "echo-set") {
            Some(r) => out.push(echo_line("set", &r, &format!("(stand-in pid {pid} started {})", game.started_unix))),
            None => out.push("ECHO set: the pipe closed".into()),
        }
        let deadline = Instant::now() + Duration::from_secs(120);
        while !quit() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let gone = Instant::now();
        send(&mut f, "echo-clear", Value::Null);
        match reply(&mut f, &mut buf, "echo-clear") {
            Some(r) => out.push(echo_line("clear", &r, &format!("({} ms after the stand-in quit)", gone.elapsed().as_millis()))),
            None => out.push("ECHO clear: the pipe closed".into()),
        }
        out
    }

    /// The live probe (needs Discord running; pc1).
    #[test]
    #[ignore]
    fn discord_echo_live() {
        use std::os::windows::process::CommandExt;
        // A hidden stand-in that lives about 4 s plays the game.
        let mut child = std::process::Command::new("ping.exe")
            .args(["-n", "5", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let pid = child.id();
        // Lastshot's own picture stands in for the game's icon (any https address works).
        let game = Game { name: "Aiming.Pro", started_unix: started_unix(pid), icon: Some(LASTSHOT_IMAGE) };
        let view = View { enabled: true, show_button: false, replay_on: true, recording: None, pro: false };
        let pipes: Vec<String> = (0..10).map(|i| format!(r"\\.\pipe\discord-ipc-{i}")).collect();
        let lines = run(&pipes, &view, &game, pid, || child.try_wait().ok().flatten().is_some());
        let _ = child.kill();
        let _ = child.wait();
        for l in &lines {
            println!("{l}");
        }
        assert!(lines.iter().any(|l| l.starts_with("ECHO set evt null name \"Aiming.Pro\"")), "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("ECHO clear evt null")), "{lines:?}");
        // The default card has the button on (settings discord_show_button: true):
        // Discord must keep "Get Lastshot" under the game's pid too (T23).
        let mut child = std::process::Command::new("ping.exe")
            .args(["-n", "4", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let pid = child.id();
        let game = Game { name: "Aiming.Pro", started_unix: started_unix(pid), icon: Some(LASTSHOT_IMAGE) };
        let lines = run(&pipes, &View { show_button: true, ..view }, &game, pid, || child.try_wait().ok().flatten().is_some());
        let _ = child.kill();
        let _ = child.wait();
        for l in &lines {
            println!("BUTTON {l}");
        }
        assert!(lines.iter().any(|l| l.starts_with("ECHO set evt null name \"Aiming.Pro\"") && !l.contains("buttons null")), "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("ECHO clear evt null")), "{lines:?}");
        // Discord allows each app 5 frames per 20 s over all its connections and
        // drops the rest (it keeps only the newest). The phases above sent 4, so
        // the lifecycle starts on an empty window, as the app would on its own
        // (pc1 2026-12-04 16:57: without this wait both "again" frames were dropped).
        std::thread::sleep(Duration::from_secs(21));
        // The app's own path (discord::Core) on the real pipes: set the tick the
        // stand-in appears, again at 5 s and 20 s, cleared within 3 s of its exit.
        let mut child = std::process::Command::new("ping.exe")
            .args(["-n", "26", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let pid = child.id();
        let lines = crate::discord::tests::live_lifecycle("Aiming.Pro", pid, started_unix(pid), Some(LASTSHOT_IMAGE), || child.try_wait().ok().flatten().is_some());
        let _ = child.kill();
        let _ = child.wait();
        for l in &lines {
            println!("LIFECYCLE {l}");
        }
        assert!(lines.iter().any(|l| l.starts_with("ECHO set evt null name \"Aiming.Pro\"")), "{lines:?}");
        assert!(!lines.iter().any(|l| l.contains("dropped by Discord")), "{lines:?}");
        assert!(lines.iter().filter(|l| l.starts_with("ECHO again evt null")).count() >= 2, "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("ECHO clear evt null")), "{lines:?}");
    }

    /// The probe itself, against a fake Discord pipe (any PC): it reads the
    /// reply the way Discord sends it and prints the lines the card expects.
    #[test]
    fn echo_probe_reads_discords_reply() {
        use std::os::windows::io::FromRawHandle;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
        use windows::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT};
        let name = format!(r"\\.\pipe\lastshot-card-echo-test-{}", std::process::id());
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateNamedPipeW(PCWSTR(wide.as_ptr()), PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, 8192, 8192, 0, None) };
        assert!(!handle.is_invalid());
        let raw = handle.0 as usize;
        let server = std::thread::spawn(move || {
            let mut f = unsafe { std::fs::File::from_raw_handle(raw as _) };
            unsafe {
                let _ = ConnectNamedPipe(windows::Win32::Foundation::HANDLE(raw as _), None);
            }
            let mut buf = Vec::new();
            let mut got = Vec::new();
            while let Some((op, v)) = read_frame(&mut f, &mut buf) {
                if op == OP_HANDSHAKE {
                    f.write_all(&encode_frame(OP_FRAME, r#"{"cmd":"DISPATCH","evt":"READY","data":{"v":1}}"#)).unwrap();
                    f.write_all(&encode_frame(OP_PING, r#"{"n":1}"#)).unwrap();
                    continue;
                }
                if v["cmd"] != "SET_ACTIVITY" {
                    continue;
                }
                // Discord answers with the activity as it took it.
                let mut data = v["args"]["activity"].clone();
                if !data.is_null() {
                    data["application_id"] = json!(APP_ID);
                }
                let r = json!({ "cmd": "SET_ACTIVITY", "data": data, "evt": null, "nonce": v["nonce"] });
                f.write_all(&encode_frame(OP_FRAME, &r.to_string())).unwrap();
                got.push(v);
                if got.len() == 2 {
                    break;
                }
            }
            got
        });
        let game = Game { name: "Aiming.Pro", started_unix: 1_764_850_000, icon: None };
        let mut polls = 0;
        let lines = run(&[r"\\.\pipe\lastshot-no-such-pipe".to_string(), name], &ON_VIEW, &game, 4242, || {
            polls += 1;
            polls > 3
        });
        let got = server.join().unwrap();
        assert_eq!(got[0]["args"]["pid"], json!(4242));
        assert!(got[1]["args"]["activity"].is_null());
        assert!(lines[0].starts_with("ECHO ready pipe lastshot-card-echo-test-"), "{lines:?}");
        assert_eq!(lines[2], "ECHO set evt null name \"Aiming.Pro\" type 0 details \"Clipping with Lastshot\" state null large_text \"Aiming.Pro\" small_text null start 1764850000 buttons null (stand-in pid 4242 started 1764850000)");
        assert!(lines[3].starts_with("ECHO clear evt null data null ("), "{lines:?}");
        // No Discord at all: one plain line, no panic.
        assert_eq!(run(&[r"\\.\pipe\lastshot-no-such-pipe".to_string()], &ON_VIEW, &game, 1, || true), vec!["ECHO no-discord: no discord-ipc pipe opened".to_string()]);
    }

    const ON_VIEW: View = View { enabled: true, show_button: false, replay_on: true, recording: None, pro: false };

    /// The stand-in's start is read from Windows, not from our clock.
    #[test]
    fn started_unix_reads_the_process() {
        let me = started_unix(std::process::id());
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        assert!(me > 1_700_000_000 && me <= now, "{me}");
        assert_eq!(started_unix(0), 0);
    }

    /// The bytes Lastshot puts on the pipe for each state, printed (the
    /// nearest check on a PC without Discord):
    /// `cargo test --lib -- --ignored card_frame_bytes --nocapture`.
    #[test]
    #[ignore]
    fn card_frame_bytes() {
        let pid = std::process::id();
        let game = Game { name: "Aiming.Pro", started_unix: started_unix(pid), icon: Some(LASTSHOT_IMAGE) };
        let states: [(&str, View, Option<&Game>); 7] = [
            ("game, clipping", ON_VIEW, Some(&game)),
            ("game, recording", View { recording: Some(false), ..ON_VIEW }, Some(&game)),
            ("game, recording paused", View { recording: Some(true), ..ON_VIEW }, Some(&game)),
            ("game, button on", View { show_button: true, ..ON_VIEW }, Some(&game)),
            ("no game (Lastshot alone, desktop)", ON_VIEW, None),
            ("no game, recording the desktop", View { recording: Some(false), ..ON_VIEW }, None),
            ("game, replay off, no recording", View { replay_on: false, ..ON_VIEW }, Some(&game)),
        ];
        println!("FRAME stand-in pid {pid} started {}", game.started_unix);
        for (what, v, g) in states {
            print_frame(pid, what, card(&v, g).as_ref());
        }
        // The no-game card (the user's opt-in), from the same one record.
        print_frame(pid, "no game, idle card opted in", idle_card(&ON_VIEW).as_ref());
        print_frame(pid, "no game, idle card, recording paused, button on", idle_card(&View { recording: Some(true), show_button: true, ..ON_VIEW }).as_ref());
        // The user's own line for the game (T67), clipping, recording, paused.
        for (what, v) in [("game, own line, clipping", ON_VIEW), ("game, own line, recording", View { recording: Some(false), ..ON_VIEW }), ("game, own line, recording paused", View { recording: Some(true), ..ON_VIEW })] {
            print_frame(pid, what, card_with_line(&v, Some(&game), Some("Grinding ranked")).as_ref());
        }
    }

    /// One state: the record (U5), then the exact bytes its frame makes.
    fn print_frame(pid: u32, what: &str, c: Option<&Card>) {
        let a = c.and_then(frame).unwrap_or(Value::Null);
        let cmd = json!({ "cmd": "SET_ACTIVITY", "args": { "pid": pid, "activity": a }, "nonce": "1" }).to_string();
        let bytes = encode_frame(OP_FRAME, &cmd);
        let head: String = bytes[..8].iter().map(|b| format!("{b:02x}")).collect();
        println!("RECORD {what}: {}", serde_json::to_string(&c).unwrap_or_default());
        println!("FRAME {what}: header {head} body {}", String::from_utf8_lossy(&bytes[8..]));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ON: View = View { enabled: true, show_button: false, replay_on: true, recording: None, pro: false };
    const AIM: Game = Game { name: "Aiming.Pro", started_unix: 1_764_850_000, icon: Some("https://cdn.example.com/aimingpro.png") };

    fn str_at<'a>(a: &'a Value, path: &[&str]) -> Option<&'a str> {
        let mut v = a;
        for p in path {
            v = v.get(*p)?;
        }
        v.as_str()
    }

    /// Every text of a frame, for the "never Lastshot as the name" rule.
    fn every_frame(view: View, game: Option<&Game>) -> Option<Value> {
        activity(&view, game)
    }

    /// T3 (Q2, Q6): the card in the user's words, byte for byte.
    #[test]
    fn card_frame_in_users_words() {
        let a = activity(&ON, Some(&AIM)).unwrap();
        assert_eq!(
            a,
            json!({
                "type": 0,
                "name": "Aiming.Pro",
                "status_display_type": 0,
                "details": "Clipping with Lastshot",
                "assets": {
                    "large_image": "https://cdn.example.com/aimingpro.png",
                    "large_text": "Aiming.Pro",
                    "small_image": LASTSHOT_IMAGE,
                    "small_text": "Lastshot",
                },
                "timestamps": { "start": 1_764_850_000u64 },
            })
        );
        let rec = View { recording: Some(false), ..ON };
        let a = activity(&rec, Some(&AIM)).unwrap();
        assert_eq!(str_at(&a, &["details"]), Some("Recording with Lastshot"));
        assert!(a.get("state").is_none());
        // Recording without replay still shows (Lastshot records the game).
        let a = activity(&View { replay_on: false, ..rec }, Some(&AIM)).unwrap();
        assert_eq!(str_at(&a, &["details"]), Some("Recording with Lastshot"));
        let paused = View { recording: Some(true), ..ON };
        let a = activity(&paused, Some(&AIM)).unwrap();
        assert_eq!((str_at(&a, &["details"]), str_at(&a, &["state"])), (Some("Recording with Lastshot"), Some("Paused")));
        // The timer is the game's: it keeps counting while a recording is paused.
        assert_eq!(a["timestamps"]["start"], json!(1_764_850_000u64));
    }

    /// T3: the timer is the game process's start, whatever Lastshot did since.
    #[test]
    fn timer_is_the_games_start() {
        for v in [ON, View { recording: Some(false), ..ON }, View { recording: Some(true), ..ON }] {
            assert_eq!(activity(&v, Some(&AIM)).unwrap()["timestamps"]["start"], json!(AIM.started_unix));
        }
        let unknown = Game { started_unix: 0, ..AIM };
        assert!(activity(&ON, Some(&unknown)).unwrap().get("timestamps").is_none());
    }

    /// T2 (Q1), T24, T26: no game, nothing is sent; replay off and no
    /// recording, nothing; switched off, nothing. There is no "without a
    /// game" switch any more: an old settings.json cannot bring one back.
    #[test]
    fn nothing_without_a_game() {
        let all = [
            ON,
            View { show_button: true, ..ON },
            View { recording: Some(false), ..ON },
            View { recording: Some(true), ..ON },
            View { replay_on: false, recording: Some(false), ..ON },
            View { pro: true, ..ON },
        ];
        for v in all {
            assert!(every_frame(v, None).is_none(), "{v:?} without a game sent a card");
        }
        assert!(activity(&View { replay_on: false, ..ON }, Some(&AIM)).is_none(), "replay off, no recording");
        assert!(activity(&View { enabled: false, ..ON }, Some(&AIM)).is_none(), "switched off");
        assert!(activity(&View { enabled: false, recording: Some(false), ..ON }, Some(&AIM)).is_none());
    }

    /// T2: no frame ever has "Lastshot" as the card's name.
    #[test]
    fn never_lastshot_as_the_name() {
        for n in ["Lastshot", "lastshot", " LASTSHOT ", "Lastshot Pro", "Lastshot.exe", "", "   ", "\u{0}\u{7}"] {
            let g = Game { name: n, ..AIM };
            assert!(activity(&ON, Some(&g)).is_none(), "{n:?} made a card");
        }
        // A game whose name only contains the word is still the game.
        let g = Game { name: "LastshotDefense", ..AIM };
        assert_eq!(activity(&ON, Some(&g)).unwrap()["name"], json!("LastshotDefense"));
        for v in [ON, View { pro: true, show_button: true, ..ON }, View { recording: Some(true), ..ON }] {
            let a = activity(&v, Some(&AIM)).unwrap();
            assert_ne!(a["name"].as_str().unwrap().to_lowercase(), "lastshot");
            assert_eq!(a["type"], json!(0));
            assert_eq!(a["status_display_type"], json!(0));
        }
    }

    /// T22 on the card: the real name goes out as written.
    #[test]
    fn real_name_kept() {
        for n in ["Aiming.Pro", "VALORANT", "Counter-Strike 2", "osu!", "Tom Clancy's Rainbow Six® Siege", "原神", "Café 🎮 Racer", "R"] {
            let a = activity(&ON, Some(&Game { name: n, ..AIM })).unwrap();
            let got = a["name"].as_str().unwrap();
            if n.chars().count() >= 2 {
                assert_eq!(got, n);
                assert_eq!(a["assets"]["large_text"], json!(n));
            } else {
                assert_eq!(got, format!("{n}{PAD}"), "one letter is padded, not dropped");
            }
        }
        // Spaces and control characters around it are not part of the name.
        assert_eq!(card_name("  Aiming.Pro\r\n").as_deref(), Some("Aiming.Pro"));
        // 128 characters at most, counted as characters, never cut inside one.
        let long: String = "é".repeat(300);
        let c = card_name(&long).unwrap();
        assert_eq!(c.chars().count(), 128);
    }

    /// T4 on the card: the game's icon big, Lastshot's in its corner; no icon
    /// or a bad one: Lastshot's big with the game as its hover text.
    #[test]
    fn icon_with_lastshot_in_the_corner() {
        let a = activity(&View { pro: true, ..ON }, Some(&AIM)).unwrap();
        assert_eq!(a["assets"]["small_image"], json!(LASTSHOT_IMAGE));
        assert_eq!(a["assets"]["small_text"], json!("Lastshot Pro"));
        let key = Game { icon: Some("aimingpro"), ..AIM };
        assert_eq!(activity(&ON, Some(&key)).unwrap()["assets"]["large_image"], json!("aimingpro"));
        for bad in [None, Some(""), Some("  "), Some("http://example.com/a.png"), Some("file:///C:/a.ico"), Some("a b")] {
            let a = activity(&ON, Some(&Game { icon: bad, ..AIM })).unwrap();
            assert_eq!(a["assets"], json!({ "large_image": LASTSHOT_IMAGE, "large_text": "Aiming.Pro" }), "{bad:?}");
        }
        let long = format!("https://x.y/{}", "a".repeat(300));
        assert_eq!(activity(&ON, Some(&Game { icon: Some(&long), ..AIM })).unwrap()["assets"]["large_image"], json!(LASTSHOT_IMAGE));
    }

    /// T23 on the card: one "Get Lastshot" button when on, none when off or in Pro.
    #[test]
    fn button() {
        let a = activity(&View { show_button: true, ..ON }, Some(&AIM)).unwrap();
        assert_eq!(a["buttons"], json!([{ "label": "Get Lastshot", "url": DOWNLOAD_URL }]));
        assert!(activity(&ON, Some(&AIM)).unwrap().get("buttons").is_none());
        assert!(activity(&View { show_button: true, pro: true, ..ON }, Some(&AIM)).unwrap().get("buttons").is_none());
    }

    /// Every text in every frame is within Discord's 2-128 characters.
    #[test]
    fn texts_within_discords_bounds() {
        let long = "x".repeat(500);
        let names = ["R", "Aiming.Pro", long.as_str()];
        let views = [ON, View { recording: Some(true), show_button: true, ..ON }, View { pro: true, ..ON }];
        for n in names {
            for v in views {
                let a = activity(&v, Some(&Game { name: n, ..AIM })).unwrap();
                for t in [&a["name"], &a["details"], &a["state"], &a["assets"]["large_text"], &a["assets"]["small_text"]] {
                    if let Some(s) = t.as_str() {
                        let c = s.chars().count();
                        assert!((MIN_TEXT..=MAX_TEXT).contains(&c), "{s:?}");
                    }
                }
            }
        }
    }

    /// The no-game frame discord.rs built by hand before the record (its
    /// idle_activity, 2026-12-04), kept here to prove idle_card + frame make
    /// the same bytes.
    fn old_idle(view: &View) -> Value {
        let (details, state) = idle_lines(view.doing().unwrap());
        let small = if view.pro { SMALL_TEXT_PRO } else { SMALL_TEXT };
        let mut a = json!({ "type": 0, "details": details, "assets": { "large_image": LASTSHOT_IMAGE, "large_text": small } });
        if let Some(s) = state {
            a["state"] = json!(s);
        }
        if view.show_button && !view.pro {
            a["buttons"] = json!([{ "label": BUTTON_LABEL, "url": DOWNLOAD_URL }]);
        }
        a
    }

    /// T66 (U5): one record makes every frame. The game's card and the
    /// no-game card are records, `frame` turns each into the activity, and
    /// the bytes are the ones Discord echoed on pc1 (T2, T3 unchanged).
    #[test]
    fn one_record_makes_the_frame() {
        let no_icon = Game { icon: None, ..AIM };
        let views = [
            ON,
            View { recording: Some(false), ..ON },
            View { recording: Some(true), show_button: true, ..ON },
            View { pro: true, show_button: true, ..ON },
            View { replay_on: false, ..ON },
            View { enabled: false, ..ON },
        ];
        for v in views {
            for g in [Some(&AIM), Some(&no_icon), None] {
                assert_eq!(activity(&v, g), card(&v, g).and_then(|c| frame(&c)), "{v:?} {g:?}");
            }
            // The no-game card: the same frame discord.rs made by hand.
            match idle_card(&v) {
                Some(c) => assert_eq!(frame(&c), Some(old_idle(&v)), "{v:?}"),
                None => assert!(!v.enabled || v.doing().is_none(), "{v:?}"),
            }
        }
        // The game's record, field by field.
        let c = card(&ON, Some(&AIM)).unwrap();
        assert_eq!(c.name.as_deref(), Some("Aiming.Pro"));
        assert_eq!(c.details.as_deref(), Some(CLIPPING));
        assert_eq!(c.start, AIM.started_unix);
        assert_eq!(c.large_image.as_deref(), AIM.icon);
        assert_eq!(c.small_image.as_deref(), Some(LASTSHOT_IMAGE));
        assert_eq!(c.small_text.as_deref(), Some(SMALL_TEXT));
        // The idle card has no name: Discord shows Lastshot's own.
        assert!(frame(&idle_card(&ON).unwrap()).unwrap().get("name").is_none());
    }

    /// U5: a record filled by hand (later the user's own card) gets Discord's
    /// bounds in `frame`, the same as the game's.
    #[test]
    fn a_hand_filled_record_gets_discords_bounds() {
        assert_eq!(frame(&Card::default()), None, "nothing to show: no frame");
        assert_eq!(frame(&Card { name: Some("   ".into()), details: Some("\u{7}".into()), ..Card::default() }), None);
        let long = "y".repeat(300);
        let c = Card {
            name: Some("  Q\u{1b}  ".into()),
            details: Some(long.clone()),
            state: Some(String::new()),
            start: 0,
            large_image: Some("http://insecure.example/a.png".into()),
            large_text: Some("big".into()),
            small_image: Some("lastshot".into()),
            small_text: Some("corner".into()),
            button: Some(Button { label: "Join".into(), url: "http://example.com".into() }),
        };
        let a = frame(&c).unwrap();
        assert_eq!(a["name"], json!(format!("Q{PAD}")));
        assert_eq!(a["status_display_type"], json!(0));
        assert_eq!(a["details"].as_str().unwrap().chars().count(), MAX_TEXT);
        assert!(a.get("state").is_none(), "an empty line is left out");
        assert!(a.get("timestamps").is_none(), "start 0: no timer");
        // An http big picture is refused; the corner one becomes the big one.
        assert_eq!(a["assets"], json!({ "large_image": "lastshot", "large_text": "corner" }));
        assert!(a.get("buttons").is_none(), "a button only with an https address");
        let b = frame(&Card { button: Some(Button { label: "  ".into(), url: DOWNLOAD_URL.into() }), ..c.clone() }).unwrap();
        assert!(b.get("buttons").is_none(), "a button only with a label");
        let ok = frame(&Card { button: Some(Button { label: "Join".into(), url: format!(" {DOWNLOAD_URL} ") }), ..c.clone() }).unwrap();
        assert_eq!(ok["buttons"], json!([{ "label": "Join", "url": DOWNLOAD_URL }]));
        // A cut at 128 never leaves a space at the end.
        let spaced = format!("{} z", "w".repeat(127));
        assert_eq!(text(&spaced).unwrap(), "w".repeat(127));
    }

    /// U5: the record goes to the preview and into settings as JSON
    /// (camelCase) and comes back the same; missing fields are empty.
    #[test]
    fn a_record_round_trips_as_json() {
        let c = card(&View { recording: Some(true), show_button: true, ..ON }, Some(&AIM)).unwrap();
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(v["largeImage"], json!(AIM.icon.unwrap()));
        assert_eq!(v["smallText"], json!(SMALL_TEXT));
        assert_eq!(v["state"], json!(PAUSED));
        assert_eq!(serde_json::from_value::<Card>(v).unwrap(), c);
        let partial: Card = serde_json::from_value(json!({ "details": "Ranked grind" })).unwrap();
        assert_eq!(partial, Card { details: Some("Ranked grind".into()), ..Card::default() });
        assert_eq!(frame(&partial), Some(json!({ "type": 0, "details": "Ranked grind" })));
    }

    /// T67 (C14 from slice A): the user's own line for a game replaces
    /// "Clipping with Lastshot"; recording is still said on the second line;
    /// every other byte stays the game card's.
    #[test]
    fn the_users_line_for_a_game() {
        let own = |v: View, l: Option<&str>| activity_with_line(&v, Some(&AIM), l);
        // No line, a blank one, a control-only one, the default itself: the
        // default bytes, exactly (R18, R19, I15).
        for l in [None, Some(""), Some("   "), Some("\u{0007}\n"), Some(" clipping with lastshot "), Some("Clipping with Lastshot")] {
            assert_eq!(own(ON, l), activity(&ON, Some(&AIM)), "{l:?}");
        }
        // Clipping: the line alone under the name; the rest unchanged.
        let a = own(ON, Some("  Grinding ranked\n")).unwrap();
        let mut want = activity(&ON, Some(&AIM)).unwrap();
        want["details"] = json!("Grinding ranked");
        assert_eq!(a, want);
        // Recording and paused: the line, then what Lastshot does (R20, I14).
        let a = own(View { recording: Some(false), ..ON }, Some("Grinding ranked")).unwrap();
        assert_eq!((str_at(&a, &["details"]), str_at(&a, &["state"])), (Some("Grinding ranked"), Some(RECORDING)));
        let a = own(View { recording: Some(true), ..ON }, Some("Grinding ranked")).unwrap();
        assert_eq!((str_at(&a, &["details"]), str_at(&a, &["state"])), (Some("Grinding ranked"), Some(RECORDING_PAUSED)));
        assert_eq!(a["timestamps"]["start"], json!(AIM.started_unix));
        // Paused without a line keeps "Paused" (unchanged).
        let a = own(View { recording: Some(true), ..ON }, None).unwrap();
        assert_eq!(str_at(&a, &["state"]), Some(PAUSED));
        // Never a card back when Lastshot neither clips nor records, or is off (R21).
        assert_eq!(own(View { replay_on: false, ..ON }, Some("Grinding ranked")), None);
        assert_eq!(own(View { enabled: false, ..ON }, Some("Grinding ranked")), None);
        assert_eq!(activity_with_line(&ON, None, Some("Grinding ranked")), None);
        // Discord's bounds (R22): one letter padded, 300 cut to 128.
        let a = own(ON, Some("x")).unwrap();
        assert_eq!(str_at(&a, &["details"]).map(|d| d.chars().count()), Some(2));
        let long = "é".repeat(300);
        let a = own(ON, Some(&long)).unwrap();
        assert_eq!(str_at(&a, &["details"]).map(|d| d.chars().count()), Some(128));
        // A game renamed "Lastshot" still shows nothing (R23).
        assert_eq!(activity_with_line(&ON, Some(&Game { name: "Lastshot", ..AIM }), Some("Grinding ranked")), None);
        // Quotes, emoji, CJK kept as written.
        let a = own(ON, Some("\"Ranked\" 原神 🎮")).unwrap();
        assert_eq!(str_at(&a, &["details"]), Some("\"Ranked\" 原神 🎮"));
        // Pro and the button: the same rules as without a line.
        let a = own(View { pro: true, show_button: true, ..ON }, Some("Grinding ranked")).unwrap();
        assert_eq!((str_at(&a, &["assets", "small_text"]), a.get("buttons")), (Some(SMALL_TEXT_PRO), None));
        // The record carries it (the preview reads the same value).
        let c = card_with_line(&ON, Some(&AIM), Some("Grinding ranked")).unwrap();
        assert_eq!((c.details.as_deref(), c.state.as_deref()), (Some("Grinding ranked"), None));
        // The no-game card has no game, so no per-game line (C18).
        assert_eq!(idle_card(&ON).unwrap().details.as_deref(), Some(IDLE_CLIPPING));
        // ... and never says "Lastshot" twice: the title already does.
        for v in [ON, View { recording: Some(false), ..ON }, View { recording: Some(true), ..ON }] {
            let c = idle_card(&v).unwrap();
            for l in [c.details, c.state].into_iter().flatten() {
                assert!(!l.to_lowercase().contains("lastshot"), "{l}");
            }
        }
    }
}
