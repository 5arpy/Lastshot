//! What a game's own files say about Discord, read once per exe version and
//! never on the status tick:
//! - whether the game sends its own Discord card (T13): the Discord SDK beside
//!   it, "discord-ipc-" in its exe, or its own Discord app found;
//! - its own Discord app (T28): Discord app ids are snowflakes (17-20 digits
//!   whose time part lies between Discord's start and now) and sit as plain
//!   text in the exe (Aiming.Pro: "708019597483442218"). The ids found are
//!   asked of Discord's public `/rpc` (one GET each, at most `MAX_IDS`); only
//!   the one whose name is the game's is kept, so the ids of an SDK sample or
//!   a channel never give another app's picture. Its card picture (`assets`)
//!   is the icon, else its app icon;
//! Everything is kept in `discord-own-apps.json`, misses too, keyed by path,
//! size and write time: a game update is looked at again, nothing else is.
//! Each entry carries the version of the rule that made it (`CACHE_V`): an
//! older one is looked at again (T75).
//!
//! What counts as "the game shows its own card" (T74, F35, U7): only its own
//! Discord app found in its exe, with art (its card picture or app icon).
//! The SDK dll beside it or "discord-ipc-" in its exe alone never do: Valorant
//! ships discord_partner_sdk.dll and shows no details of its own, so it gets
//! Lastshot's card.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

const CACHE_FILE: &str = "discord-own-apps.json";
/// The rule's version kept in each entry; older entries are looked at again
/// (2: own card = own app with art, T75).
pub const CACHE_V: u32 = 2;
/// Discord's own epoch (2015-01-01) and its first day in public (2015-05-13), in ms.
const DISCORD_EPOCH_MS: u64 = 1_420_070_400_000;
const DISCORD_START_MS: u64 = 1_431_475_200_000;
/// Ids asked of Discord per exe at most (an exe full of numbers costs no more).
pub const MAX_IDS: usize = 12;
/// The scan reads the exe in pieces of this size (the whole exe is never in RAM).
const PIECE: usize = 1 << 20;
/// A failed lookup (offline, Discord busy) is tried again after an hour.
const RETRY_SECS: u64 = 3600;
/// A locked exe (updating) is looked at again this soon (T48).
const LOCKED_RETRY_SECS: u64 = 2;
const IPC_TEXT: &[u8] = b"discord-ipc-";
/// Dlls of Discord's SDKs that a game ships when it sends its own card.
const SDK_DLLS: &[&str] = &["discord_game_sdk.dll", "discord_game_sdk_x86.dll", "discord-rpc.dll", "discord_rpc.dll", "discord_partner_sdk.dll", "discord_social_sdk.dll"];

/// What one scan of an exe found.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExeFacts {
    pub ipc: bool,
    /// Plausible Discord ids, in the order found, no doubles, at most 32.
    pub ids: Vec<u64>,
}

/// A game's own Discord app.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct OwnApp {
    pub id: String,
    pub name: String,
    /// Its first card picture (what its own card shows), an https address.
    pub asset_url: Option<String>,
    /// Its app icon, an https address.
    pub icon_url: Option<String>,
}

impl OwnApp {
    /// The picture for our card: its card picture, else its app icon.
    pub fn picture(&self) -> Option<&str> {
        self.asset_url.as_deref().or(self.icon_url.as_deref())
    }
}

/// What the game's files say about its own card (T13, T74).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct OwnCard {
    /// The Discord SDK dll beside the exe ("discord_game_sdk.dll").
    pub sdk: Option<String>,
    /// "discord-ipc-" in the exe (it talks to Discord itself).
    pub ipc: bool,
    pub app: Option<OwnApp>,
}

impl OwnCard {
    /// The game shows its own card: its own Discord app with art (T74). An SDK
    /// dll or "discord-ipc-" alone is no proof of a card with details.
    pub fn sends(&self) -> bool {
        self.app.as_ref().is_some_and(|a| a.picture().is_some())
    }

    /// Status in words: what was found (only an own app with art counts,
    /// `sends`; the SDK and the pipe text are said as found, not as a card).
    pub fn words(&self) -> Option<String> {
        if let Some(a) = self.app.as_ref().filter(|_| self.sends()) {
            return Some(format!("It has its own Discord app ({}, {})", a.name, a.id));
        }
        if let Some(d) = &self.sdk {
            return Some(format!("It ships Discord's SDK ({d})"));
        }
        self.ipc.then(|| "Its exe talks to Discord itself".to_string())
    }
}

/// Everything kept about one exe version.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Entry {
    pub card: OwnCard,
    /// Unix seconds of the look.
    pub checked: u64,
    /// `CACHE_V` of the rule that made it (0 = before versions: looked at again).
    #[serde(default)]
    pub v: u32,
}

// ------------------------------------------------------------ the exe scan

/// Scans bytes in pieces for "discord-ipc-" and Discord ids (latin1 and
/// UTF-16LE). `now_ms`: ids from the future are no ids.
pub fn scan_reader(mut r: impl Read, now_ms: u64) -> ExeFacts {
    let mut facts = ExeFacts::default();
    let mut seen: HashSet<u64> = HashSet::new();
    let mut buf = vec![0u8; PIECE];
    let ipc16: Vec<u8> = IPC_TEXT.iter().flat_map(|&b| [b, 0]).collect();
    let mut tail: Vec<u8> = Vec::new();
    // Digit runs: latin1, and UTF-16LE at both byte alignments.
    let mut run: Vec<u8> = Vec::with_capacity(24);
    let mut run16: [Vec<u8>; 2] = [Vec::with_capacity(24), Vec::with_capacity(24)];
    let mut prev: u8 = 0xff;
    let mut at: u64 = 0;
    let mut keep = |digits: &mut Vec<u8>, facts: &mut ExeFacts| {
        if (17..=20).contains(&digits.len()) && facts.ids.len() < 32 {
            if let Some(v) = std::str::from_utf8(digits).ok().and_then(|s| s.parse::<u64>().ok()) {
                if plausible_id(v, now_ms) && seen.insert(v) {
                    facts.ids.push(v);
                }
            }
        }
        digits.clear();
    };
    loop {
        let n = match r.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        if !facts.ipc {
            let mut joined = std::mem::take(&mut tail);
            joined.extend_from_slice(&buf[..n.min(64)]);
            let hit = |hay: &[u8]| hay.windows(IPC_TEXT.len()).any(|w| w == IPC_TEXT) || hay.windows(ipc16.len()).any(|w| w == ipc16.as_slice());
            facts.ipc = hit(&joined) || hit(&buf[..n]);
            tail = buf[n.saturating_sub(32)..n].to_vec();
        }
        for &b in &buf[..n] {
            if b.is_ascii_digit() {
                if run.len() <= 21 {
                    run.push(b);
                }
            } else if !run.is_empty() {
                keep(&mut run, &mut facts);
            }
            if at > 0 {
                // The UTF-16 unit that ends at this byte, aligned at (at - 1) % 2.
                let a = ((at + 1) % 2) as usize;
                if b == 0 && prev.is_ascii_digit() {
                    if run16[a].len() <= 21 {
                        run16[a].push(prev);
                    }
                } else if !run16[a].is_empty() {
                    keep(&mut run16[a], &mut facts);
                }
            }
            prev = b;
            at += 1;
        }
    }
    keep(&mut run, &mut facts);
    for r in run16.iter_mut() {
        keep(r, &mut facts);
    }
    facts
}

/// A number that can be a Discord id made between Discord's start and now.
pub fn plausible_id(v: u64, now_ms: u64) -> bool {
    let t = (v >> 22) + DISCORD_EPOCH_MS;
    (DISCORD_START_MS..=now_ms).contains(&t)
}

/// Letters and digits only, lower case: "Aiming.Pro" = "aimingpro" = "AimingPro".
pub fn plain(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

/// Discord's name for an app is the game's: the same letters, or one holds the
/// other whole (at least 4 letters: "Aiming.Pro" and "Aiming.Pro Beta").
pub fn names_match(app: &str, game: &str) -> bool {
    let (a, g) = (plain(app), plain(game));
    if a.is_empty() || g.is_empty() {
        return false;
    }
    a == g || (a.len().min(g.len()) >= 4 && (a.contains(&g) || g.contains(&a)))
}

/// What Discord says about one id.
#[derive(Debug, Clone, PartialEq)]
pub enum Lookup {
    Found { name: String, icon: Option<String> },
    /// Discord knows no app with it (404, 400): a decoy.
    Missing,
    /// Offline or Discord busy: try again later.
    Failed,
}

/// The game's own app among the ids: the first whose Discord name is the game's
/// (its name or its exe's stem). `Err(())` when a lookup failed before one was
/// found (so the miss is not kept).
pub fn pick_own_app(ids: &[u64], game: &str, stem: &str, ask: &mut dyn FnMut(u64) -> Lookup) -> Result<Option<(u64, String, Option<String>)>, ()> {
    let mut failed = false;
    for &id in ids.iter().take(MAX_IDS) {
        match ask(id) {
            Lookup::Found { name, icon } if names_match(&name, game) || names_match(&name, stem) => return Ok(Some((id, name, icon))),
            Lookup::Failed => failed = true,
            _ => {}
        }
    }
    if failed {
        Err(())
    } else {
        Ok(None)
    }
}

// ------------------------------------------------------------ Discord's API

fn rpc(id: u64) -> Lookup {
    match crate::discord_send::get_all("discord.com", &format!("/api/v9/applications/{id}/rpc"), 256 * 1024) {
        Ok((200, body)) => {
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let name = v["name"].as_str().unwrap_or("").to_string();
            if name.is_empty() {
                return Lookup::Missing;
            }
            Lookup::Found { name, icon: v["icon"].as_str().map(str::to_string) }
        }
        Ok((400 | 404, _)) => Lookup::Missing,
        _ => Lookup::Failed,
    }
}

/// The app's card picture: the asset its own card most likely shows.
/// `Err` when Discord was not reached (the look is tried again later).
fn asset_url(id: u64) -> Result<Option<String>, ()> {
    let (status, body) = crate::discord_send::get_all("discord.com", &format!("/api/v9/oauth2/applications/{id}/assets"), 512 * 1024).map_err(|_| ())?;
    match status {
        200 => {}
        400..=499 => return Ok(None),
        _ => return Err(()),
    }
    let all: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap_or_default();
    Ok(pick_asset(&all).map(|a| format!("https://cdn.discordapp.com/app-assets/{id}/{a}.png")))
}

/// Of an app's pictures: one named like a logo or a large picture, else the first.
pub fn pick_asset(all: &[serde_json::Value]) -> Option<String> {
    let id = |v: &serde_json::Value| v["id"].as_str().map(str::to_string);
    let named = |w: &str| all.iter().find(|v| v["name"].as_str().is_some_and(|n| n.to_lowercase().contains(w))).and_then(id);
    ["logo", "icon", "large", "game", "main"].iter().find_map(|w| named(w)).or_else(|| all.first().and_then(id))
}

// ------------------------------------------------------------ the cache

static CACHE: Mutex<Option<HashMap<String, Entry>>> = Mutex::new(None);
/// Exes being looked at now, and failed ones with the time to try again.
static BUSY: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// One exe version: its path, size and write time.
pub fn key_of(path: &Path) -> Option<String> {
    let m = std::fs::metadata(path).ok()?;
    let t = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    Some(format!("{}|{}|{}", path.to_string_lossy().to_lowercase(), m.len(), t))
}

fn with_cache<T>(f: impl FnOnce(&mut HashMap<String, Entry>) -> T) -> T {
    let mut c = CACHE.lock();
    let map = c.get_or_insert_with(|| {
        let mut m: HashMap<String, Entry> = std::fs::read(crate::paths::app_file(CACHE_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        // An entry of an older rule is looked at again (T75).
        m.retain(|_, e| e.v >= CACHE_V);
        m
    });
    f(map)
}

/// What is known about this exe now; when nothing is, a look is started in the
/// background (one exe at a time) and the next ticks get it.
pub fn facts(path: &Path, game: &str) -> Option<Entry> {
    let key = key_of(path)?;
    if let Some(e) = with_cache(|m| m.get(&key).cloned()).filter(|e| e.v >= CACHE_V) {
        return Some(e);
    }
    {
        let mut b = BUSY.lock();
        let busy = b.get_or_insert_with(HashMap::new);
        if busy.get(&key).is_some_and(|&until| until > now_secs()) {
            return None;
        }
        busy.insert(key.clone(), u64::MAX);
    }
    let (path, game, k) = (path.to_path_buf(), game.to_string(), key.clone());
    if std::thread::Builder::new().name("lastshot-game-app".into()).spawn(move || look(&k, &path, &game)).is_err() {
        if let Some(b) = BUSY.lock().as_mut() {
            b.remove(&key);
        }
    }
    None
}

/// The look itself (background thread, below-normal work: reads the exe once).
fn look(key: &str, path: &Path, game: &str) {
    let now_ms = now_secs() * 1000;
    // A locked exe (the game updating) or one written while read is looked at
    // again in 2 s, never kept as "no own card" (T48, F20).
    let again = |why: &str| {
        BUSY.lock().get_or_insert_with(HashMap::new).insert(key.to_string(), now_secs() + LOCKED_RETRY_SECS);
        log::info!("discord: {} {why}; looked at again in {LOCKED_RETRY_SECS} s", path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
    };
    let facts = match std::fs::File::open(path) {
        Ok(f) => scan_reader(std::io::BufReader::with_capacity(PIECE, f), now_ms),
        Err(_) => return again("is locked (updating?)"),
    };
    if key_of(path).as_deref() != Some(key) {
        return again("changed while read");
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let picked = pick_own_app(&facts.ids, game, &stem, &mut rpc);
    let app = match picked {
        Ok(Some((id, name, icon))) => {
            let icon_url = icon.filter(|h| h.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')).map(|h| format!("https://cdn.discordapp.com/app-icons/{id}/{h}.png?size=256"));
            // Its art decides the verdict (T74): a failed asset lookup with no
            // icon to fall back on is never kept as "no art".
            match asset_url(id) {
                Ok(asset_url) => Some(OwnApp { id: id.to_string(), name, asset_url, icon_url }),
                Err(()) if icon_url.is_some() => Some(OwnApp { id: id.to_string(), name, asset_url: None, icon_url }),
                Err(()) => {
                    BUSY.lock().get_or_insert_with(HashMap::new).insert(key.to_string(), now_secs() + RETRY_SECS);
                    log::info!("discord: card pictures of {stem}'s own app not looked up (Discord not reached); again in an hour");
                    return;
                }
            }
        }
        Ok(None) => None,
        Err(()) => {
            // Offline: nothing is kept, the exe is looked at again in an hour.
            BUSY.lock().get_or_insert_with(HashMap::new).insert(key.to_string(), now_secs() + RETRY_SECS);
            log::info!("discord: own app of {stem} not looked up (Discord not reached); again in an hour");
            return;
        }
    };
    let card = OwnCard { sdk: sdk_beside(path), ipc: facts.ipc, app };
    let entry = Entry { card, checked: now_secs(), v: CACHE_V };
    log::info!("discord: {stem}: own card {:?}, {} ids looked at", entry.card.words(), facts.ids.len().min(MAX_IDS));
    let json = with_cache(|m| {
        if m.len() > 400 {
            m.clear();
        }
        m.insert(key.to_string(), entry);
        serde_json::to_vec(&*m).ok()
    });
    if let Some(j) = json {
        let _ = std::fs::write(crate::paths::app_file(CACHE_FILE), j);
    }
    if let Some(b) = BUSY.lock().as_mut() {
        b.remove(key);
    }
}

/// The Discord SDK dll beside the exe, or in a Unity game's Plugins folder.
pub fn sdk_beside(exe: &Path) -> Option<String> {
    let dir = exe.parent()?;
    let mut dirs: Vec<PathBuf> = vec![dir.to_path_buf()];
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten().take(256) {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if n.ends_with("_data") || n == "plugins" || n == "thirdparty" {
                let p = e.path();
                dirs.push(p.join("Plugins"));
                dirs.push(p.join("Plugins").join("x86_64"));
                dirs.push(p.clone());
            }
        }
    }
    for d in dirs {
        for dll in SDK_DLLS {
            if d.join(dll).is_file() {
                return Some((*dll).to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const AIMING_PRO: u64 = 708019597483442218;
    const NOW_MS: u64 = 1_796_000_000_000; // 2026-12

    fn utf16(s: &str) -> Vec<u8> {
        s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect()
    }

    /// T28: the game's own id is found in its exe among decoys, and only the
    /// one Discord names like the game is kept.
    #[test]
    fn own_app_found_in_exe() {
        assert!(plausible_id(AIMING_PRO, NOW_MS));
        let decoy_sdk: u64 = 461618159171141643; // a real-looking id of another app
        let too_old: u64 = 12345678901234567; // 17 digits, before Discord
        let future: u64 = 9_000_000_000_000_000_000; // 19 digits, time after now
        let mut exe = Vec::new();
        exe.extend_from_slice(b"MZ\x90\x00 junk 2024-01-01 1234567890123456 "); // 16 digits: no id
        exe.extend_from_slice(format!("x{too_old}x {future} 123456789012345678901 ").as_bytes()); // 21 digits: none
        exe.extend_from_slice(&utf16(&format!("client_id={decoy_sdk};")));
        exe.extend_from_slice(&[0u8; 7]);
        exe.extend_from_slice(b"\x00discord-ipc-%d\x00");
        // Laid across a piece boundary: the id still reads whole.
        exe.resize(PIECE - 9, b'.');
        exe.extend_from_slice(format!("{AIMING_PRO}\x00").as_bytes());
        exe.extend_from_slice(&utf16(&AIMING_PRO.to_string()));
        let f = scan_reader(&exe[..], NOW_MS);
        assert!(f.ipc, "discord-ipc- seen");
        assert_eq!(f.ids, vec![decoy_sdk, AIMING_PRO], "only plausible ids, once each, in order");
        let mut asked = Vec::new();
        let mut ask = |id: u64| {
            asked.push(id);
            if id == AIMING_PRO {
                Lookup::Found { name: "Aiming.Pro".into(), icon: Some("6a7b5ecd489eccd8d76d8946c33ebe36".into()) }
            } else {
                Lookup::Found { name: "Game SDK Sample".into(), icon: None }
            }
        };
        let got = pick_own_app(&f.ids, "AimingPro", "AimingPro", &mut ask).unwrap();
        assert_eq!(got.map(|g| (g.0, g.1)), Some((AIMING_PRO, "Aiming.Pro".to_string())));
        // Offline before it is found: the miss is not kept.
        assert_eq!(pick_own_app(&[AIMING_PRO], "AimingPro", "x", &mut |_| Lookup::Failed), Err(()));
        // Only decoys: a kept miss.
        assert_eq!(pick_own_app(&[decoy_sdk], "AimingPro", "AimingPro", &mut |_| Lookup::Missing), Ok(None));
        assert!(names_match("Aiming.Pro", "aimingpro") && !names_match("Pro", "Aiming.Pro") && !names_match("", "x"));
        let assets: Vec<serde_json::Value> = serde_json::from_str(r#"[{"id":"1","name":"bg"},{"id":"781597976874844230","name":"logo"}]"#).unwrap();
        assert_eq!(pick_asset(&assets).as_deref(), Some("781597976874844230"));
    }

    /// T28 live: Discord's API names Aiming.Pro's app and serves its card picture.
    #[test]
    #[ignore]
    fn own_app_icon_live() {
        let Lookup::Found { name, icon } = rpc(AIMING_PRO) else { panic!("Discord did not answer for {AIMING_PRO}") };
        let asset = asset_url(AIMING_PRO);
        println!("OWN APP {AIMING_PRO} {name:?} icon {icon:?} asset {asset:?}");
        assert_eq!(name, "Aiming.Pro");
        assert!(asset.ok().flatten().is_some_and(|a| a.starts_with("https://cdn.discordapp.com/app-assets/708019597483442218/")));
    }

    /// T74, T75 (F35, U7): only the game's own app with art counts as its own
    /// card; the SDK dll or the pipe text alone get Lastshot's. Entries of the
    /// user's cache (pc1, 2026-12-04) before versions are looked at again.
    #[test]
    fn own_card_evidence() {
        let app = |asset: Option<&str>, icon: Option<&str>| OwnApp { id: AIMING_PRO.to_string(), name: "Aiming.Pro".into(), asset_url: asset.map(str::to_string), icon_url: icon.map(str::to_string) };
        let art = "https://cdn.discordapp.com/app-assets/708019597483442218/781597976874844230.png";
        // Aiming.Pro: the pipe text and its own app with its card picture: its own.
        let aiming = OwnCard { sdk: None, ipc: true, app: Some(app(Some(art), None)) };
        assert!(aiming.sends());
        assert_eq!(aiming.words().as_deref(), Some("It has its own Discord app (Aiming.Pro, 708019597483442218)"));
        // Its app icon alone is art too.
        assert!(OwnCard { app: Some(app(None, Some("https://cdn.discordapp.com/app-icons/1/a.png"))), ..Default::default() }.sends());
        // Valorant: discord_partner_sdk.dll beside it, nothing else: ours.
        let valorant = OwnCard { sdk: Some("discord_partner_sdk.dll".into()), ipc: false, app: None };
        assert!(!valorant.sends());
        assert_eq!(valorant.words().as_deref(), Some("It ships Discord's SDK (discord_partner_sdk.dll)"), "said as found, never as its own card");
        // The pipe text alone, an app with no art, nothing at all: ours.
        for c in [OwnCard { ipc: true, ..Default::default() }, OwnCard { ipc: true, app: Some(app(None, None)), ..Default::default() }, OwnCard::default()] {
            assert!(!c.sends(), "{c:?}");
        }
        // T75: the user's cached kinds, as kept before versions, are looked at again.
        let old = r#"{"c:/riot games/valorant/live/shootergame/binaries/win64/valorant-win64-shipping.exe|1|2":{"card":{"sdk":"discord_partner_sdk.dll","ipc":false,"app":null},"checked":1796000000}, "c:/games/aimingpro/aimingpro.exe|3|4":{"card":{"sdk":null,"ipc":true,"app":{"id":"708019597483442218","name":"Aiming.Pro","asset_url":"https://cdn.discordapp.com/app-assets/708019597483442218/781597976874844230.png","icon_url":null}},"checked":1796000000}, "c:/games/roblox/robloxplayerbeta.exe|5|6":{"card":{"sdk":null,"ipc":false,"app":null},"checked":1796000000,"v":2}}"#;
        let mut m: HashMap<String, Entry> = serde_json::from_str(old).unwrap();
        assert!(m.values().filter(|e| e.v == 0).all(|e| e.v < CACHE_V));
        m.retain(|_, e| e.v >= CACHE_V);
        assert_eq!(m.len(), 1, "only the entry made by this rule is kept");
        let kept = serde_json::to_string(&Entry { card: aiming.clone(), checked: 1, v: CACHE_V }).unwrap();
        assert!(kept.contains("\"v\":2"), "{kept}");
    }
}
