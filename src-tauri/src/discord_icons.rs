//! The game's own icon for the Discord card ("Playing VALORANT" with the
//! VALORANT icon, the Lastshot icon in its corner), like Medal.
//!
//! Discord shows a picture on a status only from a web address, so the icon
//! comes from Discord's own public list of the games it knows (about 25,000,
//! each with its exe names and icon): downloaded at most once a week while the
//! status is on, kept slim in `discord-games.json`, and matched to the running
//! game by its exe path. Nothing about the user is sent: it is one plain GET
//! of a public list. A game Discord does not know gets the Lastshot icon.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Lastshot's own icon (the icon of its Discord app), by web address: the app
/// has no uploaded Rich Presence pictures, so a key like "lastshot" shows nothing.
pub const LASTSHOT_ICON: &str = "https://cdn.discordapp.com/app-icons/1577036021420400852/012c149f192c5ac2c5c842ac288f7623.png?size=256";

const LIST_HOST: &str = "discord.com";
const LIST_PATH: &str = "/api/v9/applications/detectable";
const CACHE_FILE: &str = "discord-games.json";
const WEEK: u64 = 7 * 24 * 3600;
/// After a failed download, try again an hour later.
const RETRY: u64 = 3600;

/// One game of Discord's list, slim.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Game {
    pub id: String,
    pub hash: String,
    pub name: String,
    /// Windows exe paths as Discord lists them, lower case ("win64/valorant-win64-shipping.exe").
    pub exes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Saved {
    pub fetched: u64,
    pub games: Vec<Game>,
}

/// Discord's list as it comes (only the fields used).
#[derive(Deserialize)]
struct Det {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    icon_hash: Option<String>,
    #[serde(default)]
    executables: Option<Vec<DetExe>>,
}
#[derive(Deserialize)]
struct DetExe {
    #[serde(default)]
    name: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    is_launcher: bool,
}

/// Discord's list made slim: games with an icon and a Windows exe that is not a launcher.
pub fn parse_list(json: &[u8], now: u64) -> Result<Saved, String> {
    let all: Vec<Det> = serde_json::from_slice(json).map_err(|e| e.to_string())?;
    let games = all
        .into_iter()
        .filter_map(|d| {
            let hash = d.icon_hash.filter(|h| !h.is_empty())?;
            let exes: Vec<String> = d
                .executables
                .unwrap_or_default()
                .into_iter()
                .filter(|e| e.os == "win32" && !e.is_launcher && !e.name.is_empty())
                .map(|e| e.name.replace('\\', "/").trim_start_matches('>').to_lowercase())
                .collect();
            (!exes.is_empty()).then_some(Game { id: d.id, hash, name: d.name, exes })
        })
        .collect();
    Ok(Saved { fetched: now, games })
}

/// Exe names too common to name one game on their own.
/// An exe name too weak to match Discord's list on its name alone (T64, F30):
/// the generic ones below, a stem of 4 letters or fewer ("lms.exe" is Intel's
/// service, not "Last Man Standing"), and tool words. Such a name matches only
/// with the listed folders, or when the names agree.
pub fn is_weak_name(exe: &str) -> bool {
    let stem = exe.strip_suffix(".exe").unwrap_or(exe);
    GENERIC.contains(&exe)
        || stem.chars().count() <= 4
        || ["setup", "launcher", "service", "helper", "update", "install", "daemon"].iter().any(|w| stem.contains(w))
}

const GENERIC: &[&str] = &["game.exe", "launcher.exe", "start.exe", "play.exe", "client.exe", "main.exe", "app.exe", "run.exe", "setup.exe", "bin.exe", "win64.exe", "shipping.exe", "unitycrashhandler64.exe", "nw.exe", "electron.exe", "java.exe", "javaw.exe", "python.exe", "godot.exe"];

/// The list with its look-ups.
pub struct Index {
    games: Vec<Game>,
    /// Exe file name -> (the listed path, game index).
    by_exe: HashMap<String, Vec<(String, usize)>>,
    /// Lower-case name -> game index (names shared by two games are left out).
    by_name: HashMap<String, Option<usize>>,
}

impl Index {
    pub fn new(games: Vec<Game>) -> Self {
        let mut by_exe: HashMap<String, Vec<(String, usize)>> = HashMap::new();
        let mut by_name: HashMap<String, Option<usize>> = HashMap::new();
        for (i, g) in games.iter().enumerate() {
            for e in &g.exes {
                let file = e.rsplit('/').next().unwrap_or(e).to_string();
                by_exe.entry(file).or_default().push((e.clone(), i));
            }
            let n = g.name.trim().to_lowercase();
            if !n.is_empty() {
                by_name.entry(n).and_modify(|v| *v = None).or_insert(Some(i));
            }
        }
        Index { games, by_exe, by_name }
    }

    /// The game for a running exe: `path` its full path (any case and slashes),
    /// `exe` its file name, `name` the name Lastshot gives it.
    pub fn find(&self, path: &str, exe: &str, name: &str) -> Option<&Game> {
        let path = path.replace('\\', "/").to_lowercase();
        let exe = exe.to_lowercase();
        let name = name.trim().to_lowercase();
        let named = |i: &usize| self.games[*i].name.trim().to_lowercase() == name;
        let pick = |ids: Vec<usize>| -> Option<usize> {
            let mut ids = ids;
            ids.sort_unstable();
            ids.dedup();
            match ids.len() {
                0 => None,
                1 => Some(ids[0]),
                _ => ids.iter().find(|i| named(i)).copied(),
            }
        };
        if let Some(c) = self.by_exe.get(&exe) {
            // A listed path with folders must match the end of the real path.
            let strong: Vec<usize> = c.iter().filter(|(t, _)| t.contains('/') && (path == *t || path.ends_with(&format!("/{t}")))).map(|(_, i)| *i).collect();
            if let Some(i) = pick(strong) {
                return Some(&self.games[i]);
            }
            // A bare exe name: only when it is not a generic one, or the names agree.
            let weak: Vec<usize> = c.iter().filter(|(t, _)| !t.contains('/')).map(|(_, i)| *i).collect();
            if !is_weak_name(&exe) {
                if let Some(i) = pick(weak.clone()) {
                    return Some(&self.games[i]);
                }
            } else if let Some(i) = weak.into_iter().find(named) {
                return Some(&self.games[i]);
            }
        }
        self.by_name.get(&name).copied().flatten().map(|i| &self.games[i])
    }
}

pub fn icon_url(g: &Game) -> String {
    format!("https://cdn.discordapp.com/app-icons/{}/{}.png?size=256", g.id, g.hash)
}

static INDEX: Mutex<Option<Arc<Index>>> = Mutex::new(None);
/// When the list was last fetched or tried (unix seconds; 0 = never this run).
static TRIED: AtomicU64 = AtomicU64::new(0);
/// The last answer, so the exe path is read once per game process.
static MEMO: Mutex<Option<(u32, String, Option<String>)>> = Mutex::new(None);

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Loads the saved list once, and fetches a new one in the background when it
/// is missing or a week old (never more than once an hour).
fn index() -> Option<Arc<Index>> {
    let mut slot = INDEX.lock();
    let t = now();
    if slot.is_none() && TRIED.load(Ordering::Relaxed) == 0 {
        if let Ok(bytes) = std::fs::read(crate::paths::app_file(CACHE_FILE)) {
            if let Ok(saved) = serde_json::from_slice::<Saved>(&bytes) {
                if !saved.games.is_empty() {
                    let fresh = t.saturating_sub(saved.fetched) < WEEK;
                    *slot = Some(Arc::new(Index::new(saved.games)));
                    if fresh {
                        TRIED.store(t, Ordering::Relaxed);
                    }
                }
            }
        }
    }
    let tried = TRIED.load(Ordering::Relaxed);
    let due = tried == 0 || (slot.is_none() && t.saturating_sub(tried) >= RETRY) || t.saturating_sub(tried) >= WEEK;
    if due {
        TRIED.store(t, Ordering::Relaxed);
        let _ = std::thread::Builder::new().name("lastshot-discord-icons".into()).spawn(fetch);
    }
    slot.clone()
}

fn fetch() {
    let got = crate::discord_send::get_all(LIST_HOST, LIST_PATH, 64 * 1024 * 1024).and_then(|(status, body)| {
        if status != 200 {
            return Err(format!("Discord answered {status}"));
        }
        parse_list(&body, now())
    });
    match got {
        Ok(saved) if !saved.games.is_empty() => {
            if let Ok(json) = serde_json::to_vec(&saved) {
                let _ = std::fs::write(crate::paths::app_file(CACHE_FILE), json);
            }
            let n = saved.games.len();
            *INDEX.lock() = Some(Arc::new(Index::new(saved.games)));
            *MEMO.lock() = None;
            log::info!("discord: game icon list loaded ({n} games)");
        }
        Ok(_) => log::warn!("discord: game icon list was empty"),
        Err(e) => log::warn!("discord: game icon list not loaded: {e}"),
    }
}

/// Processes already looked up in the list: pid -> (exe, the game's name).
static LISTED: Mutex<Option<HashMap<u32, (String, Option<String>)>>> = Mutex::new(None);

/// The game's name when Discord's list knows this running process. Cheap: the
/// exe path is read only for exe names on the list, once per process; `path`:
/// the one the detector read (an anti-cheat game refuses to be opened).
pub fn listed_game(pid: u32, exe: &str, path: Option<&std::path::Path>) -> Option<String> {
    let exe = exe.to_lowercase();
    if let Some((e, n)) = LISTED.lock().as_ref().and_then(|m| m.get(&pid)) {
        if *e == exe {
            return n.clone();
        }
    }
    let idx = index()?;
    if !idx.by_exe.contains_key(&exe) {
        return None;
    }
    let path = path.map(|p| p.to_path_buf()).or_else(|| crate::appname::exe_path_for_pid(pid)).map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    // No name given: a generic exe ("game.exe") counts only with its listed folders.
    let name = idx.find(&path, &exe, "").map(|g| g.name.clone());
    let mut m = LISTED.lock();
    let map = m.get_or_insert_with(HashMap::new);
    if map.len() > 512 {
        map.clear();
    }
    map.insert(pid, (exe, name.clone()));
    name
}

/// The game's icon address for the Discord card when Discord's list has the
/// game; None = the Lastshot icon alone.
pub fn icon_for(pid: u32, exe: &str, name: &str) -> Option<String> {
    if let Some((p, e, url)) = MEMO.lock().as_ref() {
        if *p == pid && e == exe {
            return url.clone();
        }
    }
    // The list is not here yet (first run, offline): asked again next time.
    let idx = index()?;
    let path = crate::appname::exe_path_for_pid(pid).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| exe.to_string());
    let url = idx.find(&path, exe, name).map(icon_url);
    *MEMO.lock() = Some((pid, exe.to_string(), url.clone()));
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r#"[
      {"id":"1","name":"VALORANT","icon_hash":"v","executables":[{"is_launcher":false,"name":"win64/valorant-win64-shipping.exe","os":"win32"}]},
      {"id":"2","name":"ROBLOX","icon_hash":"r","executables":[{"is_launcher":false,"name":"robloxplayerbeta.exe","os":"win32"},{"is_launcher":true,"name":"robloxlauncher.exe","os":"win32"}]},
      {"id":"3","name":"Mac Only","icon_hash":"m","executables":[{"is_launcher":false,"name":"maconly","os":"darwin"}]},
      {"id":"4","name":"No Icon","executables":[{"is_launcher":false,"name":"noicon.exe","os":"win32"}]},
      {"id":"5","name":"Indie One","icon_hash":"a","executables":[{"is_launcher":false,"name":"game.exe","os":"win32"}]},
      {"id":"6","name":"Indie Two","icon_hash":"b","executables":[{"is_launcher":false,"name":"game.exe","os":"win32"}]},
      {"id":"7","name":"Counter-Strike 2","icon_hash":"c","executables":[{"is_launcher":false,"name":"win64/cs2.exe","os":"win32"}]}
    ]"#;

    fn idx() -> Index {
        Index::new(parse_list(LIST.as_bytes(), 1).unwrap().games)
    }

    #[test]
    fn the_list_is_made_slim() {
        let s = parse_list(LIST.as_bytes(), 9).unwrap();
        assert_eq!(s.fetched, 9);
        let ids: Vec<&str> = s.games.iter().map(|g| g.id.as_str()).collect();
        // No Windows exe, or no icon: left out. Launchers are dropped.
        assert_eq!(ids, ["1", "2", "5", "6", "7"]);
        assert_eq!(s.games[1].exes, ["robloxplayerbeta.exe"]);
    }

    #[test]
    fn games_are_found_by_their_exe_path() {
        let i = idx();
        let v = i.find(r"C:\Riot Games\VALORANT\live\ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe", "VALORANT-Win64-Shipping.exe", "Valorant").unwrap();
        assert_eq!(icon_url(v), "https://cdn.discordapp.com/app-icons/1/v.png?size=256");
        assert_eq!(i.find(r"C:\x\RobloxPlayerBeta.exe", "robloxplayerbeta.exe", "Roblox").unwrap().id, "2");
        // The listed folder must match: a cs2.exe elsewhere is not CS2 by path, but its name still finds it.
        assert_eq!(i.find(r"C:\other\cs2.exe", "cs2.exe", "Counter-Strike 2").unwrap().id, "7");
        assert!(i.find(r"C:\other\cs2.exe", "cs2.exe", "Something").is_none());
    }

    #[test]
    fn a_generic_exe_needs_the_name_to_agree() {
        let i = idx();
        assert!(i.find(r"C:\games\x\game.exe", "game.exe", "My Own Game").is_none());
        assert_eq!(i.find(r"C:\games\x\game.exe", "game.exe", "Indie Two").unwrap().id, "6");
    }

    #[test]
    fn a_bare_generic_exe_never_counts_without_a_name() {
        let i = idx();
        assert!(i.find("C:/x/game.exe", "game.exe", "").is_none());
        assert_eq!(i.find("C:/x/RobloxPlayerBeta.exe", "robloxplayerbeta.exe", "").unwrap().name, "ROBLOX");
    }

    #[test]
    fn an_unknown_game_has_no_icon() {
        assert!(idx().find(r"C:\Users\u\AppData\Local\Programs\openVaim\openVaim.exe", "openvaim.exe", "openVaim").is_none());
    }
}
