//! The game running now, for the Discord card, and the one rule for whether
//! Lastshot sends a card for it (T31).
//!
//! Detection is by local rules only, never a table of game names and never a
//! web list of games (the user, 2026-12-04: "dont make unreliable things like
//! fixed lists, and no web checks"). One place decides, in this order
//! (`judge`): Lastshot and Windows itself never; the user's "Not a game",
//! "Your games", learned games; browsers, chat, players, editors never;
//! launchers, updaters, crash handlers, anti-cheat never; Discord's own list
//! of games (what Discord itself detects); an exe installed in a game library
//! (Steam, Epic, GOG, Riot, Battle.net, EA, Ubisoft, Xbox, Roblox, a games
//! folder); in front, holding the mouse or filling its screen while played.
//! Two games: the one in front, else the newest started (`Detector::tick`).
//! Callers: `current(&Lists)` every tick, `card_policy` before every send.

use crate::game_app::{OwnApp, OwnCard};
use crate::settings::CardMode;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// The game running now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GameNow {
    /// The game's real name, as written ("Aiming.Pro").
    pub name: String,
    pub pid: u32,
    /// The exe file name as written ("AimingPro.exe").
    pub exe: String,
    pub path: Option<std::path::PathBuf>,
    /// When the game's process started, unix seconds (0 = not readable).
    pub started_unix: u64,
    /// Whether the game sends its own Discord card; None = not looked at yet
    /// (`game_app::facts`, once per exe version, off the tick).
    pub own_card: Option<OwnCard>,
    /// The picture sent as the card's large image (None = Lastshot's).
    pub icon: Option<String>,
    /// Why it counts as a game (Status says it in words: `Why::words`).
    pub why: Why,
    /// The user's own line for this game (T67); None = "Clipping with
    /// Lastshot" (or Recording). The name override is already in `name`.
    pub line: Option<String>,
    /// When Lastshot first saw this process, unix seconds: the short wait for
    /// the game's own-card verdict counts from here (T48).
    pub seen_unix: u64,
    /// "Lastshot on this game's card" (T76): the user's Always / Never win
    /// over the verdict; Never keeps the game as the one played, nothing sent.
    pub mode: CardMode,
}

impl GameNow {
    /// Why Lastshot's card is on or off for this game, in one sentence for
    /// Status (T77; the user's words for the sdk-only case).
    pub fn card_why(&self) -> String {
        let n = &self.name;
        match self.mode {
            CardMode::Never => format!("{n}: you set Lastshot on this game's card to Never, so Lastshot sends nothing for it"),
            CardMode::Always => format!("{n}: you set Lastshot on this game's card to Always, so Lastshot's card is on"),
            CardMode::Automatic => match &self.own_card {
                None => format!("{n}: looking whether it shows its own card"),
                Some(c) if c.sends() => format!("{n}: shows its own card ({}), so Lastshot leaves it alone", c.words().unwrap_or_default()),
                Some(_) => format!("{n}: shows no details of its own, so Lastshot's card is on"),
            },
        }
    }
}

/// What Lastshot sends for the game now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardPolicy {
    /// No card from Lastshot: the game shows its own (one card, like Medal).
    None,
    /// Lastshot's card, under the game's own pid.
    Ours,
    /// Lastshot's card beside the game's own (the user's opt-in): never under
    /// the game's pid, and only once the game's own card is up or 10 s passed.
    Second,
    /// Nothing yet: the game's own-card verdict is not known (at most
    /// `LOOK_WAIT_SECS`, T48), or the second card waits for the game's own
    /// card to be up or 10 s after the game started.
    SecondLater,
}

/// Seconds after the game's start when the second card goes out even if the
/// game's own card is not seen up.
pub const SECOND_CARD_AFTER_SECS: u64 = 10;

/// Seconds the card waits for the game's own-card verdict (the exe look, an
/// exe locked while it updates is looked at again) before an unknown counts as
/// "no own card" (T48). Cached looks answer the same tick.
pub const LOOK_WAIT_SECS: u64 = 6;

/// The one rule every send follows (slice C calls it before each send).
/// `second_card`: settings `discord_second_card`. `own_card_up`: Discord shows
/// the game's own card now (slice C sees it on the pipe), if known.
/// `game.mode` (T76): Never = nothing, Always = ours, at once.
/// Verdict first (T48, F20): while the game is not looked at yet, nothing is
/// sent (`SecondLater`, "not yet") for at most `LOOK_WAIT_SECS` after Lastshot
/// first saw it; only then does an unknown count as "no own card", so a game
/// with its own card never gets ours first and a clear after.
pub fn card_policy(game: &GameNow, second_card: bool, own_card_up: bool, now_unix: u64) -> CardPolicy {
    // The user's choice for this game wins over the verdict and its wait (T76).
    match game.mode {
        CardMode::Never => return CardPolicy::None,
        CardMode::Always => return CardPolicy::Ours,
        CardMode::Automatic => {}
    }
    if game.own_card.is_none() && game.seen_unix > 0 && now_unix.saturating_sub(game.seen_unix) < LOOK_WAIT_SECS {
        return CardPolicy::SecondLater;
    }
    let own = game.own_card.as_ref().is_some_and(|c| c.sends());
    if !own {
        return CardPolicy::Ours;
    }
    if !second_card {
        return CardPolicy::None;
    }
    let waited = game.started_unix > 0 && now_unix.saturating_sub(game.started_unix) >= SECOND_CARD_AFTER_SECS;
    if own_card_up || waited || game.started_unix == 0 {
        CardPolicy::Second
    } else {
        CardPolicy::SecondLater
    }
}

/// The pid a card for this game goes out under: the game's own for our card;
/// never the game's for a second card (Discord keeps one card per pid, so the
/// game's would be replaced). None = no card.
pub fn card_pid(policy: CardPolicy, game_pid: u32, own_pid: u32) -> Option<u32> {
    match policy {
        CardPolicy::Ours => Some(game_pid),
        CardPolicy::Second => Some(own_pid).filter(|p| *p != game_pid),
        CardPolicy::None | CardPolicy::SecondLater => None,
    }
}

// ------------------------------------------------------------------ the lists

/// The user's lists from Settings > Discord status, as exe file names (lower
/// case, ".exe" added). They decide before every other rule (T12).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Lists {
    /// "Your games": always a game, even a browser game or an editor.
    pub yours: Vec<String>,
    /// "Games Lastshot found": learned in play, kept in Settings.
    pub learned: Vec<String>,
    /// "Not a game": never, even when Discord or a library says it is.
    pub not_games: Vec<String>,
    /// Per game (T67, T76): Automatic / Always / Never, its own line, its own name (settings
    /// `discord_game_cards`).
    pub cards: Vec<crate::settings::GameCard>,
}

impl Lists {
    pub fn new(yours: Vec<String>, learned: Vec<String>, not_games: Vec<String>) -> Self {
        Lists { yours: exe_list(yours), learned: exe_list(learned), not_games: exe_list(not_games), cards: Vec::new() }
    }

    /// With the per-game card settings (T67).
    pub fn with_cards(mut self, cards: Vec<crate::settings::GameCard>) -> Self {
        self.cards = crate::settings::GameCard::clean_all(cards);
        self
    }

    /// The user's settings for this exe (lower case), if any.
    pub fn tweak(&self, exe_lower: &str) -> Option<&crate::settings::GameCard> {
        self.cards.iter().find(|c| c.exe.eq_ignore_ascii_case(exe_lower))
    }

    fn has(list: &[String], exe: &str) -> bool {
        list.iter().any(|e| e.eq_ignore_ascii_case(exe))
    }
}

/// A clean list of exe names from Settings: lower case, ".exe" added, no
/// folders, no doubles, at most 64.
pub fn exe_list(v: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in v {
        let e = e.trim().trim_matches('"').to_ascii_lowercase();
        // A full path was pasted: keep the file name.
        let e = e.rsplit(['\\', '/']).next().unwrap_or("").trim().to_string();
        let e = if e.ends_with(".exe") { e } else { format!("{e}.exe") };
        if e.len() > 4 && !out.contains(&e) {
            out.push(e);
        }
    }
    out.truncate(64);
    out
}

// ---------------------------------------------------------------- the rules

/// Why a process is, or is not, a game. Status shows it in words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Why {
    #[default]
    NoSign,
    Lastshot,
    NotAGame,
    /// A Windows service or system program: session 0, run by SYSTEM / LOCAL
    /// SERVICE / NETWORK SERVICE, under the Windows folder, a Microsoft store
    /// part, or a path that cannot be read (T63).
    System,
    NeverList,
    Tool,
    Yours,
    Learned,
    DiscordList,
    Library(&'static str),
    FillsScreen,
    LocksMouse,
}

impl Why {
    pub fn is_game(self) -> bool {
        matches!(self, Why::Yours | Why::Learned | Why::DiscordList | Why::Library(_) | Why::FillsScreen | Why::LocksMouse)
    }

    /// Why, in words, for Status and the test that prints every process.
    pub fn words(self) -> String {
        match self {
            Why::NoSign => "no sign of a game".into(),
            Why::Lastshot => "Lastshot or Windows itself".into(),
            Why::NotAGame => "you marked it Not a game".into(),
            Why::System => "a Windows service or system program".into(),
            Why::NeverList => "a browser, chat app, player or editor".into(),
            Why::Tool => "a launcher, updater, crash handler or anti-cheat".into(),
            Why::Yours => "it is in Your games".into(),
            Why::Learned => "Lastshot found it in play".into(),
            Why::DiscordList => "Discord knows it as a game".into(),
            Why::Library(l) => format!("it is installed in {l}"),
            Why::FillsScreen => "it fills its screen while you play".into(),
            Why::LocksMouse => "it holds the mouse while you play".into(),
        }
    }
}

/// How the app in front behaves right now (false for apps behind).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Feel {
    /// Covers its whole monitor and keeps the cursor hidden while used.
    pub fills: bool,
    /// Locks the mouse inside its window.
    pub locks: bool,
}

/// The one rule, in order. `listed`: Discord's list's name for the process;
/// `library`: the game library its exe is in. Both are asked only when the
/// rules before them did not decide (they read files).
/// `service`: the process runs in session 0 or as SYSTEM / LOCAL SERVICE /
/// NETWORK SERVICE (asked only after the user's lists).
pub fn judge(exe: &str, path: Option<&Path>, lists: &Lists, feel: Feel, service: impl FnOnce() -> bool, listed: impl FnOnce() -> Option<String>, library: impl FnOnce() -> Option<&'static str>) -> (Why, Option<String>) {
    let e = exe.to_ascii_lowercase();
    if crate::appname::is_not_an_app(&e) {
        return (Why::Lastshot, None);
    }
    if Lists::has(&lists.not_games, &e) {
        return (Why::NotAGame, None);
    }
    // The user's lists win over every rule below (T63).
    if Lists::has(&lists.yours, &e) {
        return (Why::Yours, None);
    }
    if Lists::has(&lists.learned, &e) {
        return (Why::Learned, None);
    }
    // Never a game, as a whole class (T63): a path that cannot be read, the
    // Windows folder (System32, DriverStore, SysWOW64), services.
    if path.is_none_or(|p| crate::appname::system_path(p) == Some(crate::appname::SystemPath::Windows)) || service() {
        return (Why::System, None);
    }
    if crate::appname::never_a_game(&e) {
        return (Why::NeverList, None);
    }
    if crate::appname::is_tool(&e, path) {
        return (Why::Tool, None);
    }
    if let Some(n) = listed() {
        return (Why::DiscordList, Some(n));
    }
    // A Microsoft store part (Photos, Widgets, Xbox app ...): only Discord's
    // list or the user's lists make one a game (Minecraft, Solitaire).
    if path.and_then(crate::appname::system_path) == Some(crate::appname::SystemPath::MicrosoftStore) {
        return (Why::System, None);
    }
    if let Some(l) = path.and_then(|_| library()) {
        return (Why::Library(l), None);
    }
    if feel.locks {
        return (Why::LocksMouse, None);
    }
    if feel.fills {
        return (Why::FillsScreen, None);
    }
    (Why::NoSign, None)
}

// ------------------------------------------------------------------ the name

/// What the files say the game is called.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NameFacts {
    /// Steam's appmanifest, Epic's or GOG's manifest.
    pub manifest: Option<String>,
    /// The exe's ProductName, then its FileDescription.
    pub product: Option<String>,
    pub description: Option<String>,
    /// The game's folder in a library or games folder.
    pub folder: Option<String>,
}

/// An engine's or a tool's name in the exe's version info is no game's name.
fn engine_name(n: &str) -> bool {
    let l = n.to_ascii_lowercase();
    ["unrealeditor", "ue4", "ue5", "unreal e", "unity", "godot", "cryengine", "bootstrap", "launcher", "java", "openjdk", "electron", "nw.js", "crash", "win64", "shipping", "client"]
        .iter()
        .any(|w| l.contains(w))
        || matches!(l.as_str(), "game" | "application" | "app" | "main" | "player")
}

fn fit(n: &str) -> Option<String> {
    let n = crate::game_names::clean(n.trim());
    let n: String = n.chars().take(48).collect();
    let n = n.trim().to_string();
    (!n.is_empty()).then_some(n)
}

/// The game's real name, as its makers write it (T22): its own Discord app's
/// name, Discord's list, the launcher's manifest, the exe's ProductName or
/// FileDescription (never an engine's), its folder, the window title in front,
/// else the exe name as written ("AimingPro", never "Aimingpro").
pub fn pick_name(own_app: Option<&str>, listed: Option<&str>, n: &NameFacts, title: Option<&str>, exe: &str) -> String {
    let version = [n.product.as_deref(), n.description.as_deref()].into_iter().flatten().find(|s| !engine_name(s));
    [own_app, listed, n.manifest.as_deref(), version, n.folder.as_deref(), title]
        .into_iter()
        .flatten()
        .find_map(fit)
        .unwrap_or_else(|| {
            let stem = exe.rsplit(['\\', '/']).next().unwrap_or(exe);
            let stem = stem.strip_suffix(".exe").or_else(|| stem.strip_suffix(".EXE")).unwrap_or(stem);
            fit(stem).unwrap_or_else(|| stem.to_string())
        })
}

/// The card's large picture (T4): Discord's list, the game's own Discord app,
/// Steam, Epic; None = Lastshot's.
pub fn pick_icon(listed: Option<String>, own: Option<&OwnApp>, steam: Option<String>, epic: Option<String>) -> Option<String> {
    listed.or_else(|| own.and_then(|a| a.picture().map(str::to_string))).or(steam).or(epic).filter(|u| u.starts_with("https://"))
}

/// The pictures this PC knows for the game.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IconFacts {
    pub listed: Option<String>,
    pub steam: Option<String>,
    pub epic: Option<String>,
}

// ----------------------------------------------------------------- the system

/// One running process.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Proc {
    pub pid: u32,
    /// The exe file name as written ("AimingPro.exe").
    pub exe: String,
    /// When it started, unix seconds (0 = not readable).
    pub started: u64,
    /// Its Windows session: 0 = services, never a game (T63); None = unknown.
    pub session: Option<u32>,
}

/// The window in front.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Front {
    pub pid: u32,
    pub fills: bool,
    pub locks: bool,
    /// The cursor stays hidden over it while you use the mouse or keys.
    pub takes: bool,
}

/// What detection asks of Windows (a fake one in the tests).
pub trait Sys {
    /// Sorted ids of every process (cheap: compared every tick).
    fn ids(&self) -> Vec<u32>;
    fn processes(&self) -> Vec<Proc>;
    /// The process is still the one that started then (its pid not reused).
    fn same(&self, pid: u32, started: u64) -> bool;
    fn path(&self, pid: u32) -> Option<PathBuf>;
    /// Runs as SYSTEM, LOCAL SERVICE or NETWORK SERVICE (false when unknown).
    fn service(&self, pid: u32) -> bool;
    fn front(&self) -> Option<Front>;
    fn listed(&self, pid: u32, exe: &str, path: Option<&Path>) -> Option<String>;
    /// The time now, unix seconds.
    fn now(&self) -> u64;
    fn library(&self, path: &Path) -> Option<&'static str>;
    fn names(&self, path: Option<&Path>) -> NameFacts;
    fn title(&self) -> Option<String>;
    /// The game's own Discord card, once looked at (None = not yet).
    fn own(&self, path: &Path, name: &str) -> Option<OwnCard>;
    fn icons(&self, pid: u32, exe: &str, path: Option<&Path>, name: &str) -> IconFacts;
}

/// A full look at every process is made at least this often (ticks), so a pid
/// reused between two ticks is seen within 10 s.
const RESCAN_EVERY_TICKS: u32 = 10;

/// Seconds (ticks) an unknown app must play like a game, in front, before
/// Lastshot remembers it as a game.
pub const LEARN_AFTER_TICKS: u32 = 15;

/// What is kept about one process (judged once, while it runs).
#[derive(Debug, Clone)]
struct Seen {
    exe: String,
    started: u64,
    /// When Lastshot first saw it (the timer's start when `started` is not
    /// readable; the verdict's wait, T48).
    since: u64,
    path: Option<PathBuf>,
    why: Why,
    listed: Option<String>,
    /// It played like a game in front: a game for as long as it runs.
    played: Option<Why>,
}

impl Seen {
    /// The card's start (T60, F29): the process's creation time, never the
    /// moment a card was set; when Windows does not say it, when Lastshot
    /// first saw the process. Alt-tab never changes it.
    fn start(&self) -> u64 {
        if self.started > 0 {
            self.started
        } else {
            self.since
        }
    }

    fn why(&self) -> Why {
        if self.why.is_game() {
            self.why
        } else {
            self.played.filter(|_| self.why == Why::NoSign).unwrap_or(self.why)
        }
    }
}

/// The detector: call `tick` once a second.
pub struct Detector<S: Sys> {
    sys: S,
    ids: Vec<u32>,
    seen: HashMap<u32, Seen>,
    lists: Lists,
    ticks: u32,
    now: Option<GameNow>,
    playing: (u32, u32),
    learned: Option<String>,
    /// The game last in front (pid, start): kept while a non-game app is in
    /// front (T54, F24).
    last_front: Option<(u32, u64)>,
}

impl<S: Sys> Detector<S> {
    pub fn new(sys: S) -> Self {
        Detector { sys, ids: Vec::new(), seen: HashMap::new(), lists: Lists::default(), ticks: 0, now: None, playing: (0, 0), learned: None, last_front: None }
    }

    /// An exe just learned as a game, for the caller to keep in Settings.
    pub fn take_learned(&mut self) -> Option<String> {
        self.learned.take()
    }

    /// Every process and why (the `every_running_app` test, Status).
    pub fn explain(&self) -> Vec<(u32, String, Why)> {
        let mut v: Vec<(u32, String, Why)> = self.seen.iter().map(|(p, s)| (*p, s.exe.clone(), s.why())).collect();
        v.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()).then(a.0.cmp(&b.0)));
        v
    }

    /// `rejudge`: the user's lists changed: every process is judged again, its
    /// first-seen time and how it played are kept (the timer and the learning
    /// never restart for a list change).
    fn rescan(&mut self, rejudge: bool) {
        let procs = self.sys.processes();
        let live: HashSet<(u32, &str, u64)> = procs.iter().map(|p| (p.pid, p.exe.as_str(), p.started)).collect();
        // A process that quit, or a pid now used by another process, is forgotten.
        self.seen.retain(|pid, s| live.contains(&(*pid, s.exe.as_str(), s.started)));
        let now = self.sys.now();
        for p in &procs {
            if p.pid == 0 || (!rejudge && self.seen.contains_key(&p.pid)) {
                continue;
            }
            let old = self.seen.remove(&p.pid);
            let path = match &old {
                Some(o) => o.path.clone(),
                None => self.sys.path(p.pid),
            };
            let sys = &self.sys;
            let service = || p.session == Some(0) || sys.service(p.pid);
            let (why, listed) = judge(&p.exe, path.as_deref(), &self.lists, Feel::default(), service, || sys.listed(p.pid, &p.exe, path.as_deref()), || path.as_deref().and_then(|x| sys.library(x)));
            // Verdict first (T48): the game's own-card look starts the moment
            // the process is seen, not when it is picked for the card.
            if why.is_game() && old.is_none() {
                if let Some(x) = path.as_deref() {
                    let names = sys.names(Some(x));
                    let _ = sys.own(x, &pick_name(None, listed.as_deref(), &names, None, &p.exe));
                }
            }
            let (since, played) = old.map(|o| (o.since, o.played)).unwrap_or((now, None));
            self.seen.insert(p.pid, Seen { exe: p.exe.clone(), started: p.started, since, path, why, listed, played });
        }
    }

    /// The game now: in front first, else the newest started; None = no game.
    pub fn tick(&mut self, lists: &Lists) -> Option<GameNow> {
        let ids = self.sys.ids();
        let lists_changed = *lists != self.lists;
        if lists_changed {
            self.lists = lists.clone();
            // A changed name or line is built again; the timer is kept (T60).
            self.now = None;
        }
        // The game's pid may be reused within one tick (the set looks the same).
        let reused = self.now.as_ref().is_some_and(|g| !self.seen.get(&g.pid).is_some_and(|s| self.sys.same(g.pid, s.started)));
        if ids != self.ids || lists_changed || reused || self.ticks % RESCAN_EVERY_TICKS == 0 {
            self.ids = ids;
            self.rescan(lists_changed);
        }
        self.ticks = self.ticks.wrapping_add(1);

        // The app in front: an app with no other sign plays like a game when it
        // holds the mouse, or fills its screen with the cursor hidden in use (a
        // video hides it only while you do nothing).
        let front = self.sys.front().filter(|f| self.seen.contains_key(&f.pid));
        let mut front_game = None;
        if let Some(f) = front {
            let s = self.seen.get_mut(&f.pid).expect("checked");
            if s.why == Why::NoSign && (f.locks || (f.fills && f.takes)) {
                s.played.get_or_insert(if f.locks { Why::LocksMouse } else { Why::FillsScreen });
            }
            if s.why().is_game() {
                front_game = Some(f.pid);
            }
            let unknown_plays = s.why == Why::NoSign && (f.locks || (f.fills && f.takes));
            if unknown_plays {
                self.playing = if self.playing.0 == f.pid { (f.pid, self.playing.1.saturating_add(1)) } else { (f.pid, 1) };
                if self.playing.1 == LEARN_AFTER_TICKS {
                    self.learned = Some(s.exe.to_ascii_lowercase());
                }
            }
        }

        // T54 (F24): the game in front; else the game last in front, while it
        // runs (a browser, Discord or Explorer in front changes nothing); else
        // the newest started.
        if let Some(pid) = front_game {
            self.last_front = self.seen.get(&pid).map(|s| (pid, s.started));
        }
        let last_front = self.last_front.filter(|(pid, started)| self.seen.get(pid).is_some_and(|s| s.started == *started && s.why().is_game())).map(|(pid, _)| pid);
        if last_front.is_none() {
            self.last_front = None;
        }
        let pick = front_game.or(last_front).or_else(|| self.seen.iter().filter(|(_, s)| s.why().is_game()).max_by_key(|(pid, s)| (s.start(), **pid)).map(|(pid, _)| *pid));
        let Some(pid) = pick else {
            self.now = None;
            return None;
        };
        let s = self.seen.get(&pid).cloned().expect("picked from seen");
        let same = self.now.as_ref().is_some_and(|g| g.pid == pid && g.exe == s.exe && g.seen_unix == s.since);
        if same {
            let g = self.now.as_mut().expect("same");
            g.why = s.why();
            if g.own_card.is_none() {
                if let Some(path) = s.path.as_deref() {
                    if let Some(own) = self.sys.own(path, &g.name) {
                        if let Some(app) = &own.app {
                            let mine = self.lists.tweak(&s.exe.to_ascii_lowercase()).is_some_and(|t| !t.name.is_empty());
                            if !mine {
                                g.name = fit(&app.name).unwrap_or_else(|| g.name.clone());
                            }
                            let icons = self.sys.icons(pid, &s.exe, s.path.as_deref(), &g.name);
                            g.icon = pick_icon(icons.listed, Some(app), icons.steam, icons.epic);
                        }
                        g.own_card = Some(own);
                    }
                }
            }
        } else {
            self.now = Some(self.build(pid, &s, front_game == Some(pid)));
        }
        self.now.clone()
    }

    fn build(&self, pid: u32, s: &Seen, in_front: bool) -> GameNow {
        let path = s.path.as_deref();
        let names = self.sys.names(path);
        let title = if in_front { self.sys.title() } else { None };
        // The same name the look started with in `rescan` (no window title).
        let base = pick_name(None, s.listed.as_deref(), &names, None, &s.exe);
        let own = path.and_then(|p| self.sys.own(p, &base));
        let app = own.as_ref().and_then(|o| o.app.as_ref());
        let name = pick_name(app.map(|a| a.name.as_str()), s.listed.as_deref(), &names, title.as_deref(), &s.exe);
        let icons = self.sys.icons(pid, &s.exe, path, &name);
        let icon = pick_icon(icons.listed, app, icons.steam, icons.epic);
        // T67: the user's own name and line for this game.
        let tweak = self.lists.tweak(&s.exe.to_ascii_lowercase());
        let name = tweak.map(|t| t.name.clone()).filter(|n| !n.is_empty()).unwrap_or(name);
        let line = tweak.map(|t| t.line.clone()).filter(|l| !l.is_empty());
        // T76: Never keeps it the game played (F36), only nothing is sent.
        let mode = tweak.map(|t| t.card).unwrap_or_default();
        GameNow { name, pid, exe: s.exe.clone(), path: s.path.clone(), started_unix: s.start(), own_card: own, icon, why: s.why(), line, seen_unix: s.since, mode }
    }
}

// ------------------------------------------------------------------ the live one

/// Windows itself.
pub struct Live;

static LIVE: Mutex<Option<Detector<Live>>> = Mutex::new(None);

/// The game running now (call once a tick, ~1 s; cheap when nothing started
/// or quit: one process-id list and the window in front).
pub fn current(lists: &Lists) -> Option<GameNow> {
    LIVE.lock().get_or_insert_with(|| Detector::new(Live)).tick(lists)
}

/// An exe just learned as a game (once), for Settings' "Games Lastshot found".
pub fn take_learned() -> Option<String> {
    LIVE.lock().as_mut().and_then(|d| d.take_learned())
}

impl Sys for Live {
    fn ids(&self) -> Vec<u32> {
        live::process_ids()
    }
    fn processes(&self) -> Vec<Proc> {
        live::processes()
    }
    fn same(&self, pid: u32, started: u64) -> bool {
        started == 0 || live::started(pid).is_none_or(|s| s == started)
    }
    fn path(&self, pid: u32) -> Option<PathBuf> {
        crate::appname::exe_path_for_pid(pid).or_else(|| live::image_path(pid))
    }
    fn front(&self) -> Option<Front> {
        let pid = crate::appname::foreground_pid()?;
        let fills = live::front_fills_monitor();
        let locks = live::front_locks_mouse();
        let takes = fills && live::front_takes_mouse();
        Some(Front { pid, fills, locks, takes })
    }
    fn service(&self, pid: u32) -> bool {
        live::service(pid)
    }
    fn listed(&self, pid: u32, exe: &str, path: Option<&Path>) -> Option<String> {
        crate::discord_icons::listed_game(pid, exe, path)
    }
    fn now(&self) -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
    }
    fn library(&self, path: &Path) -> Option<&'static str> {
        crate::game_names::library_of(path)
    }
    fn names(&self, path: Option<&Path>) -> NameFacts {
        let Some(p) = path else { return NameFacts::default() };
        NameFacts {
            manifest: crate::game_names::manifest_name(p),
            product: crate::appname::version_string(p, "ProductName"),
            description: crate::appname::version_string(p, "FileDescription"),
            folder: crate::game_names::folder_name(p),
        }
    }
    fn title(&self) -> Option<String> {
        crate::appname::foreground_title()
    }
    fn own(&self, path: &Path, name: &str) -> Option<OwnCard> {
        crate::game_app::facts(path, name).map(|e| e.card)
    }
    fn icons(&self, pid: u32, exe: &str, path: Option<&Path>, name: &str) -> IconFacts {
        IconFacts {
            listed: crate::discord_icons::icon_for(pid, exe, name),
            steam: path.and_then(crate::game_names::steam_icon),
            epic: path.and_then(crate::game_names::epic_icon),
        }
    }
}

#[cfg(windows)]
mod live {
    use super::Proc;
    use std::path::PathBuf;

    /// Sorted ids of every running process (one EnumProcesses call: no names).
    pub fn process_ids() -> Vec<u32> {
        use windows::Win32::System::ProcessStatus::EnumProcesses;
        let mut buf = vec![0u32; 4096];
        let mut bytes = 0u32;
        if unsafe { EnumProcesses(buf.as_mut_ptr(), (buf.len() * 4) as u32, &mut bytes) }.is_err() {
            return Vec::new();
        }
        buf.truncate(bytes as usize / 4);
        buf.sort_unstable();
        buf
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(class: u32, info: *mut std::ffi::c_void, len: u32, ret: *mut u32) -> i32;
    }

    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;

    fn unix_of_filetime(v: i64) -> u64 {
        ((v.max(0) as u64) / 10_000_000).saturating_sub(11_644_473_600)
    }

    /// Every process with its exe name and start time, from one system call
    /// (no process is opened, so games behind an anti-cheat are listed too).
    pub fn processes() -> Vec<Proc> {
        // SystemProcessInformation = 5.
        let mut buf: Vec<u64> = vec![0; 64 * 1024];
        for _ in 0..4 {
            let mut need = 0u32;
            let st = unsafe { NtQuerySystemInformation(5, buf.as_mut_ptr() as *mut _, (buf.len() * 8) as u32, &mut need) };
            if st == STATUS_INFO_LENGTH_MISMATCH {
                buf = vec![0; (need as usize / 8) + 16 * 1024];
                continue;
            }
            if st < 0 {
                break;
            }
            return parse(&buf);
        }
        toolhelp()
    }

    /// SYSTEM_PROCESS_INFORMATION, 64-bit: next at 0, CreateTime at 0x20,
    /// ImageName (UNICODE_STRING) at 0x38, UniqueProcessId at 0x50, SessionId
    /// at 0x64.
    fn parse(buf: &[u64]) -> Vec<Proc> {
        let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, buf.len() * 8) };
        let mut out = Vec::new();
        let mut off = 0usize;
        while off + 0x68 <= bytes.len() && out.len() < 8192 {
            let rd32 = |o: usize| u32::from_le_bytes(bytes[off + o..off + o + 4].try_into().unwrap());
            let rd64 = |o: usize| u64::from_le_bytes(bytes[off + o..off + o + 8].try_into().unwrap());
            let next = rd32(0) as usize;
            let created = rd64(0x20) as i64;
            let len = u16::from_le_bytes(bytes[off + 0x38..off + 0x3a].try_into().unwrap()) as usize;
            let name_ptr = rd64(0x40) as usize;
            let pid = rd64(0x50) as u32;
            let base = bytes.as_ptr() as usize;
            let exe = if len > 0 && name_ptr >= base && name_ptr + len <= base + bytes.len() {
                let s = unsafe { std::slice::from_raw_parts(name_ptr as *const u16, len / 2) };
                String::from_utf16_lossy(s)
            } else {
                String::new()
            };
            let session = rd32(0x64);
            out.push(Proc { pid, exe, started: if created > 0 { unix_of_filetime(created) } else { 0 }, session: Some(session) });
            if next == 0 {
                break;
            }
            off += next;
        }
        out
    }

    /// The old way, if the system call is refused: names only.
    fn toolhelp() -> Vec<Proc> {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
        let mut out = Vec::new();
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            if Process32FirstW(snap, &mut e).is_ok() {
                loop {
                    let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                    // No session here (the fallback): the token and the path still judge.
                    out.push(Proc { pid: e.th32ProcessID, exe: String::from_utf16_lossy(&e.szExeFile[..len]), started: started(e.th32ProcessID).unwrap_or(0), session: None });
                    if Process32NextW(snap, &mut e).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }
        out
    }

    /// Runs as SYSTEM, LOCAL SERVICE or NETWORK SERVICE (T63). False when it
    /// cannot be opened (an anti-cheat game is judged by its path instead).
    pub fn service(pid: u32) -> bool {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::Security::{GetTokenInformation, IsWellKnownSid, TokenUser, WinLocalServiceSid, WinLocalSystemSid, WinNetworkServiceSid, TOKEN_QUERY, TOKEN_USER};
        use windows::Win32::System::Threading::{OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
            let mut tok = HANDLE::default();
            let mut out = false;
            if OpenProcessToken(h, TOKEN_QUERY, &mut tok).is_ok() {
                let mut buf = [0u64; 64];
                let mut need = 0u32;
                if GetTokenInformation(tok, TokenUser, Some(buf.as_mut_ptr() as *mut _), (buf.len() * 8) as u32, &mut need).is_ok() {
                    let sid = (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid;
                    out = [WinLocalSystemSid, WinLocalServiceSid, WinNetworkServiceSid].into_iter().any(|k| IsWellKnownSid(sid, k).as_bool());
                }
                let _ = CloseHandle(tok);
            }
            let _ = CloseHandle(h);
            out
        }
    }

    /// When the process started; None = it cannot be opened (anti-cheat) or is gone.
    pub fn started(pid: u32) -> Option<u64> {
        use windows::Win32::Foundation::{CloseHandle, FILETIME};
        use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u).is_ok();
            let _ = CloseHandle(h);
            if !ok {
                return None;
            }
            Some(unix_of_filetime((((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64) as i64))
        }
    }

    /// The exe path of a process that refuses to be opened (anti-cheat games),
    /// without opening it: SystemProcessIdInformation, then the device name
    /// turned into a drive letter.
    pub fn image_path(pid: u32) -> Option<PathBuf> {
        #[repr(C)]
        struct IdInfo {
            pid: usize,
            len: u16,
            max: u16,
            buf: *mut u16,
        }
        let mut name = vec![0u16; 1024];
        let mut info = IdInfo { pid: pid as usize, len: 0, max: (name.len() * 2) as u16, buf: name.as_mut_ptr() };
        // SystemProcessIdInformation = 88.
        let st = unsafe { NtQuerySystemInformation(88, &mut info as *mut _ as *mut _, std::mem::size_of::<IdInfo>() as u32, std::ptr::null_mut()) };
        if st < 0 || info.len == 0 {
            return None;
        }
        let nt = String::from_utf16_lossy(&name[..(info.len as usize / 2).min(name.len())]);
        dos_path(&nt).map(PathBuf::from)
    }

    /// "\Device\HarddiskVolume3\Games\x.exe" -> "C:\Games\x.exe".
    fn dos_path(nt: &str) -> Option<String> {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::QueryDosDeviceW;
        for letter in b'A'..=b'Z' {
            let drive = format!("{}:", letter as char);
            let mut buf = [0u16; 512];
            let n = unsafe { QueryDosDeviceW(&HSTRING::from(drive.as_str()), Some(&mut buf)) } as usize;
            if n == 0 {
                continue;
            }
            let dev = String::from_utf16_lossy(&buf[..buf[..n].iter().position(|&c| c == 0).unwrap_or(n)]);
            if !dev.is_empty() && nt.len() > dev.len() && nt[..dev.len()].eq_ignore_ascii_case(&dev) && nt.as_bytes()[dev.len()] == b'\\' {
                return Some(format!("{drive}{}", &nt[dev.len()..]));
            }
        }
        None
    }

    /// The window in front covers its whole monitor (taskbar too): a game in
    /// borderless or exclusive full screen. A maximised window leaves the taskbar.
    pub fn front_fills_monitor() -> bool {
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

    /// The cursor is hidden over the window in front while you use the mouse
    /// or keys (in the last 2 seconds): a game keeps it hidden in play, a video
    /// player only while you do nothing.
    pub fn front_takes_mouse() -> bool {
        use windows::Win32::Foundation::RECT;
        use windows::Win32::System::SystemInformation::GetTickCount;
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        use windows::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetForegroundWindow, GetWindowRect, CURSORINFO, CURSOR_SHOWING};
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_invalid() {
                return false;
            }
            let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
            if GetCursorInfo(&mut ci).is_err() || (ci.flags.0 & CURSOR_SHOWING.0) != 0 {
                return false;
            }
            let mut r = RECT::default();
            if GetWindowRect(hwnd, &mut r).is_err() {
                return false;
            }
            let p = ci.ptScreenPos;
            let over = p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom;
            let mut li = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
            let used = GetLastInputInfo(&mut li).as_bool() && GetTickCount().wrapping_sub(li.dwTime) < 2000;
            over && used
        }
    }

    /// The app in front locks the mouse inside its window (ClipCursor), as games
    /// do in play. A lock to the whole desktop is no lock.
    pub fn front_locks_mouse() -> bool {
        use windows::Win32::Foundation::RECT;
        use windows::Win32::UI::WindowsAndMessaging::{GetClipCursor, GetForegroundWindow, GetSystemMetrics, GetWindowRect, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_invalid() {
                return false;
            }
            let mut c = RECT::default();
            if GetClipCursor(&mut c).is_err() {
                return false;
            }
            let (vx, vy) = (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN));
            let (vw, vh) = (GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
            if c.left <= vx && c.top <= vy && c.right >= vx + vw && c.bottom >= vy + vh {
                return false;
            }
            let mut r = RECT::default();
            if GetWindowRect(hwnd, &mut r).is_err() {
                return false;
            }
            // Inside the window (its frame may stick out a few pixels).
            c.left >= r.left - 16 && c.top >= r.top - 16 && c.right <= r.right + 16 && c.bottom <= r.bottom + 16
        }
    }
}

#[cfg(not(windows))]
mod live {
    use super::Proc;
    use std::path::PathBuf;
    pub fn process_ids() -> Vec<u32> {
        Vec::new()
    }
    pub fn processes() -> Vec<Proc> {
        Vec::new()
    }
    pub fn image_path(_pid: u32) -> Option<PathBuf> {
        None
    }
    pub fn started(_pid: u32) -> Option<u64> {
        None
    }
    pub fn service(_pid: u32) -> bool {
        false
    }
    pub fn front_fills_monitor() -> bool {
        false
    }
    pub fn front_takes_mouse() -> bool {
        false
    }
    pub fn front_locks_mouse() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::game_app::OwnApp;

    /// Aiming.Pro's own card: its own Discord app with its card picture (T74).
    fn art() -> OwnCard {
        OwnCard { ipc: true, app: Some(OwnApp { id: "708019597483442218".into(), name: "Aiming.Pro".into(), asset_url: Some("https://cdn.discordapp.com/app-assets/708019597483442218/1.png".into()), icon_url: None }), ..Default::default() }
    }

    fn game(own: Option<OwnCard>, started: u64) -> GameNow {
        GameNow { name: "Aiming.Pro".into(), pid: 4242, exe: "AimingPro.exe".into(), started_unix: started, own_card: own, ..Default::default() }
    }

    /// T31: none (own card, switch off), ours (no own card), second card
    /// (switch on: never the game's pid, after its own is up or 10 s).
    #[test]
    fn card_policy_table() {
        let sdk = OwnCard { sdk: Some("discord_game_sdk.dll".into()), ..Default::default() };
        let ipc = OwnCard { ipc: true, ..Default::default() };
        let app = art();
        let none = OwnCard::default();
        let t0 = 1_000_000;
        // No own card (or not looked at yet), or the SDK / pipe text alone (T74):
        // ours, under the game's pid, switch or not.
        for g in [game(Some(none.clone()), t0), game(None, t0), game(Some(sdk), t0), game(Some(ipc), t0)] {
            for second in [false, true] {
                assert_eq!(card_policy(&g, second, false, t0), CardPolicy::Ours);
            }
        }
        assert_eq!(card_pid(CardPolicy::Ours, 4242, 99), Some(4242));
        for own in [app] {
            let g = game(Some(own), t0);
            // Own card, switch off: nothing from us, ever.
            assert_eq!(card_policy(&g, false, false, t0 + 60), CardPolicy::None);
            assert_eq!(card_policy(&g, false, true, t0 + 60), CardPolicy::None);
            assert_eq!(card_pid(CardPolicy::None, 4242, 99), None);
            // Switch on: after its own is up, or 10 s after the game started.
            assert_eq!(card_policy(&g, true, false, t0 + 3), CardPolicy::SecondLater);
            assert_eq!(card_policy(&g, true, true, t0 + 3), CardPolicy::Second);
            assert_eq!(card_policy(&g, true, false, t0 + SECOND_CARD_AFTER_SECS), CardPolicy::Second);
            assert_eq!(card_pid(CardPolicy::SecondLater, 4242, 99), None);
        }
        // The second card never goes under the game's pid.
        assert_eq!(card_pid(CardPolicy::Second, 4242, 99), Some(99));
        assert_eq!(card_pid(CardPolicy::Second, 4242, 4242), None);
        // Start unreadable: no waiting on a timer that cannot run.
        assert_eq!(card_policy(&game(Some(art()), 0), true, false, t0), CardPolicy::Second);
    }

    /// No table of game names in the detection files (the user's rule).
    #[test]
    fn no_fixed_game_names() {
        for (file, src) in [("game_detect.rs", include_str!("game_detect.rs")), ("game_app.rs", include_str!("game_app.rs"))] {
            let code = src.split("#[cfg(test)]").next().unwrap_or(src);
            for banned in ["known_game(", "KNOWN", "\"valorant", "\"roblox", "\"fortnite"] {
                assert!(!code.contains(banned), "{file} names games ({banned})");
            }
        }
    }

    // ------------------------------------------------------------ detection

    use std::cell::RefCell;

    /// A PC made of plain data.
    #[derive(Default)]
    struct Fake {
        procs: RefCell<Vec<(Proc, Option<PathBuf>)>>,
        front: RefCell<Option<Front>>,
        listed: Vec<(&'static str, &'static str)>,
        own: RefCell<Option<OwnCard>>,
        /// Per exe (a part of its path, lower case): its own card, before `own`.
        owns: Vec<(&'static str, OwnCard)>,
        names: NameFacts,
        clock: RefCell<u64>,
        services: Vec<u32>,
    }

    impl Fake {
        fn add(&self, pid: u32, exe: &str, started: u64, path: &str) {
            let path = (!path.is_empty()).then(|| PathBuf::from(path));
            self.procs.borrow_mut().push((Proc { pid, exe: exe.into(), started, session: Some(1) }, path));
        }
        fn quit(&self, pid: u32) {
            self.procs.borrow_mut().retain(|(p, _)| p.pid != pid);
        }
    }

    impl Sys for &Fake {
        fn ids(&self) -> Vec<u32> {
            let mut v: Vec<u32> = self.procs.borrow().iter().map(|(p, _)| p.pid).collect();
            v.sort_unstable();
            v
        }
        fn processes(&self) -> Vec<Proc> {
            self.procs.borrow().iter().map(|(p, _)| p.clone()).collect()
        }
        fn same(&self, pid: u32, started: u64) -> bool {
            self.procs.borrow().iter().any(|(p, _)| p.pid == pid && p.started == started)
        }
        fn path(&self, pid: u32) -> Option<PathBuf> {
            self.procs.borrow().iter().find(|(p, _)| p.pid == pid).and_then(|(_, x)| x.clone())
        }
        fn service(&self, pid: u32) -> bool {
            self.services.contains(&pid)
        }
        fn now(&self) -> u64 {
            *self.clock.borrow()
        }
        fn front(&self) -> Option<Front> {
            *self.front.borrow()
        }
        fn listed(&self, _pid: u32, exe: &str, _path: Option<&Path>) -> Option<String> {
            self.listed.iter().find(|(e, _)| e.eq_ignore_ascii_case(exe)).map(|(_, n)| n.to_string())
        }
        fn library(&self, path: &Path) -> Option<&'static str> {
            crate::game_names::library_of(path)
        }
        fn names(&self, _path: Option<&Path>) -> NameFacts {
            self.names.clone()
        }
        fn title(&self) -> Option<String> {
            None
        }
        fn own(&self, path: &Path, _name: &str) -> Option<OwnCard> {
            let p = path.to_string_lossy().to_lowercase();
            self.owns.iter().find(|(part, _)| p.contains(part)).map(|(_, c)| c.clone()).or_else(|| self.own.borrow().clone())
        }
        fn icons(&self, _pid: u32, _exe: &str, _path: Option<&Path>, _name: &str) -> IconFacts {
            IconFacts::default()
        }
    }

    const VAL: &str = r"C:\Riot Games\VALORANT\live\ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe";

    /// T7, R1, R2, R9: the rules in order, no name table, no web.
    #[test]
    fn rules_decide_in_order() {
        let none = Lists::default();
        let j = |exe: &str, path: &str, lists: &Lists, feel: Feel, listed: Option<&str>| {
            let p = (!path.is_empty()).then(|| PathBuf::from(path));
            judge(exe, p.as_deref(), lists, feel, || false, || listed.map(str::to_string), || p.as_deref().and_then(crate::game_names::library_of)).0
        };
        let f = Feel::default();
        // Libraries by path.
        assert_eq!(j("VALORANT-Win64-Shipping.exe", VAL, &none, f, None), Why::Library("Riot Games"));
        assert_eq!(j("Hades.exe", r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe", &none, f, None), Why::Library("Steam"));
        assert_eq!(j("Fortnite.exe", r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64\Fortnite.exe", &none, f, None), Why::Library("Epic Games"));
        assert_eq!(j("RobloxPlayerBeta.exe", r"C:\Users\x\AppData\Local\Roblox\Versions\version-1\RobloxPlayerBeta.exe", &none, f, None), Why::Library("Roblox"));
        assert_eq!(j("Starfield.exe", r"C:\XboxGames\Starfield\Content\Starfield.exe", &none, f, None), Why::Library("Xbox"));
        assert_eq!(j("itch.exe", r"D:\Games\Celeste\Celeste.exe", &none, f, None), Why::Library("a games folder"));
        // A user named like a tool is still the user: only folders below count.
        assert_eq!(j("Celeste.exe", r"C:\Users\crashlauncher\Games\Celeste\Celeste.exe", &none, f, None), Why::Library("a games folder"));
        // R1: launchers, updaters, crash handlers, anti-cheat beside the game.
        for (exe, path) in [
            ("RiotClientServices.exe", r"C:\Riot Games\Riot Client\RiotClientServices.exe"),
            ("UnityCrashHandler64.exe", r"D:\SteamLibrary\steamapps\common\Hades\UnityCrashHandler64.exe"),
            ("EasyAntiCheat_EOS.exe", r"C:\Program Files (x86)\EasyAntiCheat_EOS\EasyAntiCheat_EOS.exe"),
            ("start_protected_game.exe", r"D:\SteamLibrary\steamapps\common\Elden\EasyAntiCheat\start_protected_game.exe"),
            ("steamwebhelper.exe", r"C:\Program Files (x86)\Steam\bin\cef\steamwebhelper.exe"),
            ("EpicGamesLauncher.exe", r"C:\Program Files (x86)\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe"),
            ("RobloxPlayerLauncher.exe", r"C:\Users\x\AppData\Local\Roblox\Versions\version-1\RobloxPlayerLauncher.exe"),
            ("CrashReportClient.exe", r"C:\Program Files\Epic Games\Fortnite\Engine\Binaries\Win64\CrashReportClient.exe"),
        ] {
            assert!(!j(exe, path, &none, f, Some("Listed")).is_game(), "{exe} is a tool");
        }
        // Never: Lastshot, Windows, browsers, chat, players, editors, even in front.
        let plays = Feel { fills: true, locks: true };
        for exe in ["Lastshot.exe", "explorer.exe", "chrome.exe", "Discord.exe", "vlc.exe", "Code.exe", "POWERPNT.EXE", "mstsc.exe"] {
            assert!(!j(exe, "", &none, plays, None).is_game(), "{exe}");
        }
        // In front with no other sign: holding the mouse, or filling the screen
        // with the cursor hidden while used (the detector checks the "used").
        assert_eq!(j("AimingPro.exe", r"C:\Tools\AimingPro\AimingPro.exe", &none, Feel { fills: false, locks: true }, None), Why::LocksMouse);
        assert_eq!(j("AimingPro.exe", r"C:\Tools\AimingPro\AimingPro.exe", &none, f, None), Why::NoSign);
        // Discord's list.
        assert_eq!(j("AimingPro.exe", r"C:\Tools\AimingPro\AimingPro.exe", &none, f, Some("Aiming.Pro")), Why::DiscordList);
        // R9: the user's lists first: Not a game beats Discord's list and a
        // library; Your games beats the never list.
        let lists = Lists::new(vec!["chrome".into()], vec!["aimingpro.exe".into()], vec![r"C:\Riot Games\VALORANT\live\ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe".into()]);
        assert_eq!(j("VALORANT-Win64-Shipping.exe", VAL, &lists, plays, Some("VALORANT")), Why::NotAGame);
        assert_eq!(j("chrome.exe", "", &lists, f, None), Why::Yours);
        assert_eq!(j("AimingPro.exe", "", &lists, f, None), Why::Learned);
        assert_eq!(j("Lastshot.exe", "", &Lists::new(vec!["lastshot.exe".into()], vec![], vec![]), f, None), Why::Lastshot);
    }

    /// T9, T10, R11, clear within 3 s (T11's pick part), R10.
    #[test]
    fn clear_within_3s() {
        let pc = Fake::default();
        pc.add(4, "System", 0, "");
        pc.add(100, "explorer.exe", 1000, r"C:\Windows\explorer.exe");
        pc.add(200, "Discord.exe", 1100, r"C:\Users\x\AppData\Local\Discord\app-1\Discord.exe");
        *pc.front.borrow_mut() = Some(Front { pid: 200, ..Default::default() });
        let mut d = Detector::new(&pc);
        let lists = Lists::default();
        assert_eq!(d.tick(&lists), None, "no game: nothing");
        // T9: started behind Discord: found the next tick.
        pc.add(300, "VALORANT-Win64-Shipping.exe", 2000, VAL);
        let g = d.tick(&lists).expect("found in 1 s");
        assert_eq!((g.pid, g.started_unix, g.why), (300, 2000, Why::Library("Riot Games")));
        // T10: a second game started later wins while neither is in front ...
        pc.add(400, "Hades.exe", 3000, r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe");
        assert_eq!(d.tick(&lists).map(|g| g.pid), Some(400), "the newest");
        // ... and the one in front wins over a newer one behind (R11).
        *pc.front.borrow_mut() = Some(Front { pid: 300, ..Default::default() });
        assert_eq!(d.tick(&lists).map(|g| g.pid), Some(300), "the one in front");
        // Quit: gone the very next tick (well within 3 s).
        pc.quit(300);
        assert_eq!(d.tick(&lists).map(|g| g.pid), Some(400));
        pc.quit(400);
        assert_eq!(d.tick(&lists), None, "cleared at once");
        // R10: a pid reused by another process is no game.
        pc.add(500, "Hades.exe", 4000, r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe");
        assert_eq!(d.tick(&lists).map(|g| g.pid), Some(500));
        pc.quit(500);
        pc.add(500, "notepad.exe", 4001, r"C:\Windows\notepad.exe");
        assert_eq!(d.tick(&lists), None, "pid 500 is notepad now");
        // T12: the lists change: judged again at once.
        let mine = Lists::new(vec!["notepad.exe".into()], vec![], vec![]);
        assert_eq!(d.tick(&mine).map(|g| g.why), Some(Why::Yours));
    }

    /// R3: two exes of one game (a stub that starts the real one, a tool beside
    /// it): the game itself, so its own card and ours are the same pid (T5).
    #[test]
    fn the_game_not_the_tool_beside_it() {
        let pc = Fake::default();
        pc.add(10, "VALORANT.exe", 1000, r"C:\Riot Games\VALORANT\live\VALORANT.exe");
        pc.add(11, "RiotClientServices.exe", 999, r"C:\Riot Games\Riot Client\RiotClientServices.exe");
        pc.add(12, "VALORANT-Win64-Shipping.exe", 1002, VAL);
        pc.add(13, "UnityCrashHandler64.exe", 1003, r"C:\Riot Games\VALORANT\live\UnityCrashHandler64.exe");
        let mut d = Detector::new(&pc);
        assert_eq!(d.tick(&Lists::default()).map(|g| g.pid), Some(12));
        // In front it is the window's own process, whatever started last.
        pc.add(14, "VALORANT.exe", 1010, r"C:\Riot Games\VALORANT\live\VALORANT.exe");
        *pc.front.borrow_mut() = Some(Front { pid: 12, ..Default::default() });
        assert_eq!(d.tick(&Lists::default()).map(|g| g.pid), Some(12));
    }

    /// R2: in front, filling the screen counts only with the cursor hidden in
    /// use (a video hides it only while you watch); holding the mouse counts;
    /// 15 s of play learn it; once played it stays the game behind Discord.
    #[test]
    fn front_rules_and_learning() {
        let pc = Fake::default();
        pc.add(20, "SlideShow.exe", 1000, r"C:\Tools\SlideShow.exe");
        pc.add(21, "AimingPro.exe", 1001, r"C:\Tools\AimingPro\AimingPro.exe");
        pc.add(22, "Discord.exe", 900, "");
        let mut d = Detector::new(&pc);
        let lists = Lists::default();
        *pc.front.borrow_mut() = Some(Front { pid: 20, fills: true, locks: false, takes: false });
        assert_eq!(d.tick(&lists), None, "a full-screen slideshow is no game");
        *pc.front.borrow_mut() = Some(Front { pid: 21, fills: true, locks: false, takes: true });
        let g = d.tick(&lists).expect("plays like a game");
        assert_eq!((g.pid, g.why, g.name.as_str()), (21, Why::FillsScreen, "AimingPro"));
        for _ in 1..LEARN_AFTER_TICKS {
            d.tick(&lists);
        }
        assert_eq!(d.take_learned().as_deref(), Some("aimingpro.exe"));
        assert_eq!(d.take_learned(), None, "once");
        *pc.front.borrow_mut() = Some(Front { pid: 22, ..Default::default() });
        assert_eq!(d.tick(&lists).map(|g| g.pid), Some(21), "still the game behind Discord");
    }

    /// T22: the real name as its makers write it.
    #[test]
    fn real_name_kept() {
        let none = NameFacts::default();
        assert_eq!(pick_name(None, None, &none, None, "AimingPro.exe"), "AimingPro", "as written, never Aimingpro");
        assert_eq!(pick_name(Some("Aiming.Pro"), None, &none, None, "AimingPro.exe"), "Aiming.Pro");
        assert_eq!(pick_name(None, Some("VALORANT"), &none, None, "VALORANT-Win64-Shipping.exe"), "VALORANT");
        let engine = NameFacts { product: Some("Unreal Engine".into()), description: Some("BootstrapPackagedGame".into()), folder: Some("Hades II".into()), ..Default::default() };
        assert_eq!(pick_name(None, None, &engine, Some("Window"), "Hades2.exe"), "Hades II", "never an engine's name");
        let made = NameFacts { manifest: Some("Counter-Strike 2".into()), product: Some("cs2".into()), ..Default::default() };
        assert_eq!(pick_name(None, None, &made, None, "cs2.exe"), "Counter-Strike 2");
        let product = NameFacts { product: Some("Minecraft\u{2122}  Launcher Game".into()), description: Some("Terraria".into()), ..Default::default() };
        assert_eq!(pick_name(None, None, &product, None, "Terraria.exe"), "Terraria");
        assert_eq!(pick_name(None, None, &none, Some("Celeste"), "game.exe"), "Celeste");
    }

    /// T4, T29: the icon order, and the game keeps what was picked.
    #[test]
    fn icon_choice_kept() {
        let app = OwnApp { id: "1".into(), name: "Aiming.Pro".into(), asset_url: Some("https://cdn.discordapp.com/app-assets/1/2.png".into()), icon_url: None };
        let s = || Some("https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/1/a.jpg".to_string());
        let e = || Some("https://cdn1.epicgames.com/x.jpg".to_string());
        assert_eq!(pick_icon(Some("https://cdn.discordapp.com/app-icons/9/9.png".into()), Some(&app), s(), e()).as_deref(), Some("https://cdn.discordapp.com/app-icons/9/9.png"));
        assert_eq!(pick_icon(None, Some(&app), s(), e()), app.asset_url.clone());
        assert_eq!(pick_icon(None, None, s(), e()), s());
        assert_eq!(pick_icon(None, None, None, e()), e());
        assert_eq!(pick_icon(None, None, None, None), None, "Lastshot's");
        // Never a local file (P5: a friend's Discord cannot fetch it).
        assert_eq!(pick_icon(None, None, Some(r"C:\x.png".into()), None), None);
        // The own card arrives after the first tick: name and icon follow it.
        let pc = Fake::default();
        pc.add(30, "AimingPro.exe", 1000, r"D:\Games\AimingPro\AimingPro.exe");
        let mut d = Detector::new(&pc);
        let g = d.tick(&Lists::default()).unwrap();
        assert_eq!((g.name.as_str(), g.icon.as_deref(), g.own_card.is_none()), ("AimingPro", None, true));
        *pc.own.borrow_mut() = Some(OwnCard { app: Some(app.clone()), ..Default::default() });
        let g = d.tick(&Lists::default()).unwrap();
        assert_eq!((g.name.as_str(), g.icon.clone()), ("Aiming.Pro", app.asset_url.clone()));
        assert!(g.own_card.as_ref().is_some_and(|c| c.sends()));
    }

    /// T48 (F20, U2): verdict first: nothing while the game's own card is not
    /// known, at most LOOK_WAIT_SECS after Lastshot first saw it.
    #[test]
    fn verdict_first() {
        let t0 = 1_000_000;
        let mut g = game(None, t0 - 3600);
        g.seen_unix = t0;
        for second in [false, true] {
            assert_eq!(card_policy(&g, second, false, t0), CardPolicy::SecondLater, "not looked at: nothing yet");
            assert_eq!(card_pid(card_policy(&g, second, false, t0 + LOOK_WAIT_SECS - 1), 4242, 99), None);
            assert_eq!(card_policy(&g, second, false, t0 + LOOK_WAIT_SECS), CardPolicy::Ours, "the wait is short");
        }
        // Known in time: an own card means none from us, never ours first.
        g.own_card = Some(art());
        assert_eq!(card_policy(&g, false, false, t0 + 1), CardPolicy::None);
        // The detector: the look is asked the tick the process appears.
        let pc = Fake::default();
        *pc.clock.borrow_mut() = t0;
        pc.add(300, "AimingPro.exe", t0 - 50, r"D:\SteamLibrary\steamapps\common\Aiming.Pro\AimingPro.exe");
        let mut d = Detector::new(&pc);
        let g = d.tick(&Lists::default()).expect("a game");
        assert_eq!((g.seen_unix, g.own_card.is_none()), (t0, true));
        assert_eq!(card_policy(&g, false, false, t0), CardPolicy::SecondLater);
        *pc.own.borrow_mut() = Some(art());
        let g = d.tick(&Lists::default()).expect("a game");
        assert_eq!(card_policy(&g, false, false, t0 + 1), CardPolicy::None, "its own card: one card, never ours then a clear");
    }

    /// T54 (F24, U3), T60 (F29, U4): the game last in front stays while a
    /// non-game app is in front; A -> B -> A keeps each game's own start.
    #[test]
    fn keeps_front_and_timer() {
        let pc = Fake::default();
        *pc.clock.borrow_mut() = 9000;
        pc.add(10, "RobloxPlayerBeta.exe", 1000, r"C:\Users\x\AppData\Local\Roblox\Versions\version-1\RobloxPlayerBeta.exe");
        pc.add(20, "AimingPro.exe", 2000, r"D:\SteamLibrary\steamapps\common\Aiming.Pro\AimingPro.exe");
        pc.add(30, "brave.exe", 500, r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe");
        let mut d = Detector::new(&pc);
        let l = Lists::default();
        let front = |pid| *pc.front.borrow_mut() = Some(Front { pid, ..Default::default() });
        front(20);
        assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((20, 2000)));
        front(30); // a browser in front changes nothing
        assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((20, 2000)), "the game last in front stays");
        front(10); // Roblox
        assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((10, 1000)));
        front(30);
        assert_eq!(d.tick(&l).map(|g| g.pid), Some(10), "Roblox stays, not the newest");
        front(20); // back to Aiming.Pro: its start, never the switch time
        assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((20, 2000)), "A-B-A keeps A's start");
        // The game last in front quits: the other one, at its own start.
        pc.quit(20);
        assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((10, 1000)));
        // A start Windows does not give: when Lastshot first saw it, kept.
        pc.add(40, "Hades.exe", 0, r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe");
        front(40);
        assert_eq!(d.tick(&l).map(|g| g.started_unix), Some(9000));
        *pc.clock.borrow_mut() = 9100;
        front(10);
        d.tick(&l);
        front(40);
        assert_eq!(d.tick(&l).map(|g| g.started_unix), Some(9000), "kept across alt-tab");
        // A list change re-judges, the timer stays.
        let mine = Lists::new(vec![], vec![], vec![]).with_cards(vec![crate::settings::GameCard { exe: "hades".into(), name: "My Hades".into(), ..Default::default() }]);
        assert_eq!(d.tick(&mine).map(|g| (g.name, g.started_unix)), Some(("My Hades".to_string(), 9000)));
    }

    /// T76 (F35, U7): per game Automatic / Always / Never; the user's choice
    /// wins over the verdict and its wait, Automatic follows the verdict.
    #[test]
    fn override_wins() {
        use crate::settings::GameCard;
        let t0 = 1_000_000;
        let sdk_only = OwnCard { sdk: Some("discord_partner_sdk.dll".into()), ..Default::default() };
        let own = art();
        let with = |own: Option<OwnCard>, mode| GameNow { mode, seen_unix: t0, ..game(own, t0 - 100) };
        // Automatic: sdk-only is ours (Valorant, U7); own app with art is none.
        assert_eq!(card_policy(&with(Some(sdk_only.clone()), CardMode::Automatic), false, false, t0), CardPolicy::Ours);
        assert_eq!(card_policy(&with(Some(own.clone()), CardMode::Automatic), false, false, t0), CardPolicy::None);
        for c in [None, Some(sdk_only.clone()), Some(own.clone())] {
            for second in [false, true] {
                for up in [false, true] {
                    // Always: ours at once, even over its own card and before the verdict.
                    assert_eq!(card_policy(&with(c.clone(), CardMode::Always), second, up, t0), CardPolicy::Ours, "{c:?}");
                    // Never: nothing, ever.
                    assert_eq!(card_policy(&with(c.clone(), CardMode::Never), second, up, t0 + 60), CardPolicy::None, "{c:?}");
                }
            }
        }
        // Status says why (T77): the user's words for the sdk-only case.
        let mut v = with(Some(sdk_only), CardMode::Automatic);
        v.name = "Valorant".into();
        assert_eq!(v.card_why(), "Valorant: shows no details of its own, so Lastshot's card is on");
        assert!(with(Some(own), CardMode::Automatic).card_why().contains("shows its own card (It has its own Discord app (Aiming.Pro"));
        assert!(with(None, CardMode::Never).card_why().ends_with("to Never, so Lastshot sends nothing for it"));
        assert!(with(None, CardMode::Always).card_why().ends_with("to Always, so Lastshot's card is on"));
        assert!(with(None, CardMode::Automatic).card_why().contains("looking"));
        // The mode reaches the game from the lists and follows a change at once.
        let pc = Fake { listed: vec![("VALORANT-Win64-Shipping.exe", "VALORANT")], ..Default::default() };
        pc.add(10, "VALORANT-Win64-Shipping.exe", 1000, r"C:Riot GamesVALORANTliveShooterGameBinariesWin64VALORANT-Win64-Shipping.exe");
        let mut d = Detector::new(&pc);
        assert_eq!(d.tick(&Lists::default()).map(|g| g.mode), Some(CardMode::Automatic));
        let row = |card| Lists::default().with_cards(vec![GameCard { exe: "valorant-win64-shipping".into(), card, ..Default::default() }]);
        assert_eq!(d.tick(&row(CardMode::Always)).map(|g| (g.mode, g.started_unix)), Some((CardMode::Always, 1000)), "the timer stays");
        assert_eq!(d.tick(&row(CardMode::Never)).map(|g| (g.pid, g.mode)), Some((10, CardMode::Never)));
        // An Automatic row with nothing else changes nothing and is not kept.
        assert!(GameCard::clean_all(vec![GameCard { exe: "x".into(), ..Default::default() }]).is_empty());
        // A new row's mode wins over an old hide left in it; old hide = Never.
        let old: GameCard = serde_json::from_str(r#"{"exe":"x.exe","hide":true}"#).unwrap();
        assert_eq!(GameCard::clean_all(vec![old.clone()])[0].card, CardMode::Never);
        assert_eq!(GameCard::clean_all(vec![GameCard { card: CardMode::Always, ..old }])[0].card, CardMode::Always);
        let json = serde_json::to_string(&GameCard::clean_all(vec![GameCard { exe: "x".into(), card: CardMode::Never, ..Default::default() }])).unwrap();
        assert_eq!(json, r#"[{"exe":"x.exe","card":"never","line":"","name":""}]"#, "hide is never written again");
    }

    /// T81 (F36, U8): Valorant (sdk-only, ours) last in front, Aiming.Pro (its
    /// own card, started later) behind, a browser in front: Valorant stays,
    /// with its start; on Never too, Aiming.Pro is never pulled in.
    #[test]
    fn keeps_front_over_own_card() {
        let own = art();
        let pc = Fake { listed: vec![("VALORANT-Win64-Shipping.exe", "VALORANT"), ("AimingPro.exe", "Aiming.Pro")], owns: vec![("valorant", OwnCard { sdk: Some("discord_partner_sdk.dll".into()), ..Default::default() }), ("aimingpro", own)], ..Default::default() };
        *pc.clock.borrow_mut() = 9000;
        pc.add(10, "VALORANT-Win64-Shipping.exe", 1000, r"C:Riot GamesVALORANTliveShooterGameBinariesWin64VALORANT-Win64-Shipping.exe");
        pc.add(11, "VALORANT.exe", 990, r"C:Riot GamesVALORANTliveVALORANT.exe");
        pc.add(20, "AimingPro.exe", 5000, r"D:SteamLibrarysteamappscommonAiming.ProAimingPro.exe");
        pc.add(30, "brave.exe", 500, r"C:Program FilesBraveSoftwareBrave-BrowserApplicationrave.exe");
        let front = |pid| *pc.front.borrow_mut() = Some(Front { pid, ..Default::default() });
        for mode in [CardMode::Automatic, CardMode::Never] {
            let l = Lists::default().with_cards(vec![crate::settings::GameCard { exe: "valorant-win64-shipping".into(), card: mode, ..Default::default() }]);
            let mut d = Detector::new(&pc);
            front(10);
            let g = d.tick(&l).expect("Valorant");
            assert_eq!((g.pid, g.started_unix), (10, 1000));
            for _ in 0..5 {
                front(30); // alt-tab to the browser
                let g = d.tick(&l).expect("a game");
                assert_eq!((g.name.as_str(), g.pid, g.started_unix, g.mode), ("VALORANT", 10, 1000, mode), "Valorant kept, never the newer Aiming.Pro");
                let want = if mode == CardMode::Never { CardPolicy::None } else { CardPolicy::Ours };
                assert_eq!(card_policy(&g, false, false, 9000), want);
            }
            // The launcher is never counted beside it.
            assert!(d.explain().iter().any(|(p, _, w)| *p == 11 && !w.is_game()), "{:?}", d.explain());
            // In front, Aiming.Pro shows its own card; back to the browser: it stays.
            front(20);
            let g = d.tick(&l).expect("Aiming.Pro");
            assert_eq!((g.pid, card_policy(&g, false, false, 9000)), (20, CardPolicy::None), "{:?}", d.explain());
            front(30);
            assert_eq!(d.tick(&l).map(|g| g.pid), Some(20));
            front(10);
            assert_eq!(d.tick(&l).map(|g| (g.pid, g.started_unix)), Some((10, 1000)), "A-B-A keeps Valorant's start");
        }
    }

    /// T63, T64 (F30): never a game as a class; the user's list wins.
    #[test]
    fn never_service() {
        let pc = Fake { services: vec![60], listed: vec![("LMS.exe", "Last Man Standing"), ("svchost.exe", "Svc Game")], ..Default::default() };
        // Intel's LMS.exe: session 0, under DriverStore, listed by Discord by name.
        pc.procs.borrow_mut().push((Proc { pid: 50, exe: "LMS.exe".into(), started: 10, session: Some(0) }, Some(PathBuf::from(r"C:\Windows\System32\DriverStore\FileRepository\lms.inf_amd64_1\LMS.exe"))));
        pc.add(51, "svchost.exe", 10, r"C:\Windows\System32\svchost.exe");
        pc.add(52, "NVDisplay.Container.exe", 10, r"C:\Windows\System32\DriverStore\FileRepository\nv_dispi.inf_amd64_1\Display.NvContainer\NVDisplay.Container.exe");
        pc.add(60, "IntelGfxSvc.exe", 10, r"C:\Program Files\Intel\Graphics\IntelGfxSvc.exe");
        pc.add(61, "Unknown.exe", 10, "");
        pc.add(62, "PhoneExperienceHost.exe", 10, r"C:\Program Files\WindowsApps\Microsoft.YourPhone_1_x64\PhoneExperienceHost.exe");
        let mut d = Detector::new(&pc);
        assert_eq!(d.tick(&Lists::default()), None, "no game open: nothing");
        for (pid, _, why) in d.explain() {
            assert!(!why.is_game(), "pid {pid}");
            if pid != 51 {
                assert_eq!(why, Why::System, "pid {pid}");
            }
        }
        // The user's list wins.
        let mine = Lists::new(vec!["lms.exe".into()], vec![], vec![]);
        assert_eq!(d.tick(&mine).map(|g| g.why), Some(Why::Yours));
        // T64: a short or tool-like exe name never matches Discord's list alone.
        for (exe, weak) in [("lms.exe", true), ("cs2.exe", true), ("gameupdater.exe", true), ("setup_x.exe", true), ("robloxplayerbeta.exe", false), ("valorant.exe", false)] {
            assert_eq!(crate::discord_icons::is_weak_name(exe), weak, "{exe}");
        }
    }

    /// T67 (F31, U6): per game: hide, its own line, its own name.
    #[test]
    fn per_game_card() {
        let pc = Fake::default();
        pc.add(10, "RobloxPlayerBeta.exe", 1000, r"C:\Users\x\AppData\Local\Roblox\Versions\version-1\RobloxPlayerBeta.exe");
        pc.add(20, "Hades.exe", 2000, r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe");
        let mut d = Detector::new(&pc);
        let card = |exe: &str, hide, line: &str, name: &str| crate::settings::GameCard { exe: exe.into(), hide, line: line.into(), name: name.into(), ..Default::default() };
        // An old profile's hide is Never (T76): still the game played (the
        // newest), nothing sent for it, the other game never pulled in (F36).
        let l = Lists::default().with_cards(vec![card("Hades.exe", true, "", "")]);
        let g = d.tick(&l).expect("a game");
        assert_eq!((g.pid, g.mode), (20, CardMode::Never));
        assert_eq!(card_policy(&g, true, true, 1_000_000), CardPolicy::None);
        assert!(d.explain().iter().any(|(p, _, w)| *p == 20 && w.is_game()));
        // Its own line and name.
        let l = Lists::default().with_cards(vec![card("robloxplayerbeta", false, "  grinding   obby ", "Roblox")]);
        let g = d.tick(&l).expect("a game");
        assert_eq!((g.pid, g.name.as_str(), g.line.as_deref()), (20, "Hades", None), "Hades is newest, untouched");
        *pc.front.borrow_mut() = Some(Front { pid: 10, ..Default::default() });
        let g = d.tick(&l).expect("a game");
        assert_eq!((g.name.as_str(), g.line.as_deref()), ("Roblox", Some("grinding obby")));
        // Clean: empty rows dropped, one row per exe, text cut at 128.
        let v = crate::settings::GameCard::clean_all(vec![card("a.exe", false, "", ""), card("B", false, &"x".repeat(300), ""), card("b.exe", true, "", "")]);
        assert_eq!(v, vec![crate::settings::GameCard { exe: "b.exe".into(), card: CardMode::Never, ..Default::default() }]);
        assert_eq!(crate::settings::GameCard::clean_all(vec![card("c", false, &"x".repeat(300), "")])[0].line.len(), crate::settings::GAME_CARD_TEXT_MAX);
    }

    /// T8: every process on this PC and why (run by hand, it reads this PC).
    #[test]
    #[ignore]
    fn every_running_app() {
        let mut d = Detector::new(Live);
        let t = std::time::Instant::now();
        let g = d.tick(&Lists::default());
        let first = t.elapsed();
        let t = std::time::Instant::now();
        d.tick(&Lists::default());
        let next = t.elapsed();
        for (pid, exe, why) in d.explain() {
            println!("{pid:>6}  {exe:<40} {}{}", if why.is_game() { "GAME: " } else { "" }, why.words());
        }
        println!("first look {first:?}, next tick {next:?}, {} processes", d.explain().len());
        println!("the game now: {g:?}");
    }
}
