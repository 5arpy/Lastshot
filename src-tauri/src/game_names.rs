//! Real game names from the launchers' own records, so clips, folders and the
//! Discord status say "Elden Ring", not "eldenring" or "Shipping".
//!
//! From the exe's full path (read with a limited query, never opening a
//! protected game's memory):
//! - **Steam:** `<library>\steamapps\common\<installdir>\...`: the library's
//!   `appmanifest_*.acf` whose `installdir` matches gives `name`.
//! - **Epic:** `%ProgramData%\Epic\EpicGamesLauncher\Data\Manifests\*.item`
//!   (JSON) whose `InstallLocation` holds the exe gives `DisplayName`.
//! - **GOG:** `HKLM\SOFTWARE\WOW6432Node\GOG.com\Games\*` whose `path`
//!   holds the exe gives `gameName`.
//! - **Xbox / Microsoft Store PC games:** `...\XboxGames\<Name>\Content\...`.
//! - **Other launchers** (Riot, EA, Ubisoft, Battle.net folders, a "Games"
//!   folder): the folder under the games root.
//!
//! Everything is read on demand and cached per library / launcher for a
//! minute (a game installed meanwhile is found on the next look).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// The launcher records read lately: (key, read at, installdir or location
/// -> name).
type Cache = HashMap<String, (Instant, Vec<(String, String)>)>;
static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
const FRESH: Duration = Duration::from_secs(60);

fn cached(key: &str, read: impl FnOnce() -> Vec<(String, String)>) -> Vec<(String, String)> {
    if let Some((at, v)) = CACHE.lock().get_or_insert_with(HashMap::new).get(key) {
        if at.elapsed() < FRESH {
            return v.clone();
        }
    }
    let v = read();
    CACHE.lock().get_or_insert_with(HashMap::new).insert(key.to_string(), (Instant::now(), v.clone()));
    v
}

/// A launcher's name made fit for a folder and a card: no trademark signs,
/// single spaces.
pub fn clean(name: &str) -> String {
    let n: String = name.chars().filter(|c| !matches!(c, '\u{2122}' | '\u{00ae}' | '\u{00a9}')).collect();
    n.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The path's parts, lower case, for matching.
fn parts(path: &Path) -> Vec<String> {
    path.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect()
}

/// The quoted key/value pairs of a Steam `.acf` (Valve KeyValues), flat.
pub fn acf_pairs(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in text.lines() {
        let mut quoted = Vec::new();
        let mut cur = String::new();
        let mut inside = false;
        let mut esc = false;
        for c in line.chars() {
            if inside {
                if esc {
                    cur.push(c);
                    esc = false;
                } else if c == '\\' {
                    esc = true;
                } else if c == '"' {
                    quoted.push(std::mem::take(&mut cur));
                    inside = false;
                } else {
                    cur.push(c);
                }
            } else if c == '"' {
                inside = true;
            }
        }
        if quoted.len() == 2 {
            out.push((quoted[0].to_lowercase(), quoted[1].clone()));
        }
    }
    out
}

/// installdir -> name for one Steam library (`<library>\steamapps`).
fn steam_library(steamapps: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(steamapps) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().to_lowercase();
        if !(n.starts_with("appmanifest_") && n.ends_with(".acf")) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
        let pairs = acf_pairs(&text);
        let get = |k: &str| pairs.iter().find(|(key, _)| key == k).map(|(_, v)| v.clone());
        if let (Some(dir), Some(name)) = (get("installdir"), get("name")) {
            out.push((dir.to_lowercase(), name));
        }
    }
    out
}

/// The Steam name for an exe under `steamapps\common`.
pub fn steam_name(path: &Path) -> Option<String> {
    let p = parts(path);
    let i = p.windows(2).position(|w| w[0] == "steamapps" && w[1] == "common")?;
    let dir = p.get(i + 2)?.clone();
    let steamapps: PathBuf = path.components().take(i + 1).collect();
    let lib = cached(&format!("steam:{}", steamapps.to_string_lossy().to_lowercase()), || steam_library(&steamapps));
    let name = lib.iter().find(|(d, _)| *d == dir).map(|(_, n)| n.clone());
    // No manifest (a copied folder): the install folder is still a good name.
    Some(clean(&name.unwrap_or_else(|| path.components().nth(i + 2).map(|c| c.as_os_str().to_string_lossy().to_string()).unwrap_or_default())))
        .filter(|n| !n.is_empty())
}

/// location (lower case, no trailing slash) -> name from Epic's manifests.
fn epic_items() -> Vec<(String, String)> {
    let base = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    let dir = base.join(r"Epic\EpicGamesLauncher\Data\Manifests");
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&dir) else { return out };
    for e in rd.flatten() {
        if !e.file_name().to_string_lossy().to_lowercase().ends_with(".item") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        if let (Some(loc), Some(name)) = (v.get("InstallLocation").and_then(|x| x.as_str()), v.get("DisplayName").and_then(|x| x.as_str())) {
            out.push((norm(loc), name.to_string()));
        }
    }
    out
}

/// A folder path for prefix matching: lower case, forward slashes, no
/// trailing slash.
fn norm(p: &str) -> String {
    p.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// The longest known location holding `path`.
pub fn by_location(path: &Path, items: &[(String, String)]) -> Option<String> {
    let p = norm(&path.to_string_lossy());
    items
        .iter()
        .filter(|(loc, _)| !loc.is_empty() && (p == *loc || p.starts_with(&format!("{loc}/"))))
        .max_by_key(|(loc, _)| loc.len())
        .map(|(_, n)| clean(n))
}

#[cfg(windows)]
fn gog_items() -> Vec<(String, String)> {
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ};
    let mut out = Vec::new();
    unsafe {
        let mut root = HKEY::default();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(r"SOFTWARE\WOW6432Node\GOG.com\Games"), 0, KEY_READ, &mut root).is_err() {
            return out;
        }
        let read = |key: HKEY, sub: &str, value: &str| -> Option<String> {
            let mut buf = vec![0u16; 1024];
            let mut len = (buf.len() * 2) as u32;
            RegGetValueW(key, &HSTRING::from(sub), &HSTRING::from(value), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len)).ok().ok()?;
            let n = (len as usize / 2).saturating_sub(1).min(buf.len());
            Some(String::from_utf16_lossy(&buf[..n]))
        };
        for i in 0..512u32 {
            let mut name = [0u16; 256];
            let mut len = name.len() as u32;
            if RegEnumKeyExW(root, i, PWSTR(name.as_mut_ptr()), &mut len, None, PWSTR::null(), None, None).is_err() {
                break;
            }
            let sub = String::from_utf16_lossy(&name[..len as usize]);
            if let (Some(path), Some(game)) = (read(root, &sub, "path"), read(root, &sub, "gameName")) {
                out.push((norm(&path), game));
            }
        }
        let _ = RegCloseKey(root);
    }
    out
}

#[cfg(not(windows))]
fn gog_items() -> Vec<(String, String)> {
    Vec::new()
}

/// Folder names that only hold a game's exe, never name it.
fn generic(dir: &str) -> bool {
    matches!(
        dir,
        "bin" | "bin64" | "binaries" | "win64" | "win32" | "x64" | "x86" | "_retail_" | "_classic_" | "_ptr_" | "retail" | "game" | "client"
            | "content" | "windows" | "windowsnoeditor" | "wingdk" | "shipping" | "live" | "release" | "app" | "data"
    )
}

/// Folders under a games root that hold a launcher or a tool, not a game
/// (`Epic Games\Launcher`, `Riot Games\Riot Client`): closing one must not
/// save a "game" clip of the desktop.
fn not_a_game(dir: &str) -> bool {
    ["launcher", "riot client", "installer", "redist", "crash", "updater", "uninstall", "setup"].iter().any(|w| dir.contains(w))
}

/// The game folder for an exe under a launcher's or the user's games root
/// (`...\Riot Games\VALORANT\...`, `D:\Games\Hades\Hades.exe`,
/// `...\XboxGames\Starfield\Content\...`).
pub fn folder_name(path: &Path) -> Option<String> {
    let p = parts(path);
    let comps: Vec<String> = path.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect();
    // The exe itself is the last part; only folders count.
    let dirs = p.len().saturating_sub(1);
    for i in 0..dirs {
        let d = p[i].as_str();
        let root = d == "xboxgames"
            || d == "games"
            || d.ends_with(" games")
            || d == "steamlibrary"
            || d == "ubisoft game launcher"
            || d == "battle.net games";
        if !root {
            continue;
        }
        // The first folder below the root that is not a generic one.
        let mut j = i + 1;
        while j < dirs && generic(&p[j]) {
            j += 1;
        }
        if j < dirs && !generic(&p[j]) && !not_a_game(&p[j]) {
            let n = clean(&comps[j]);
            if !n.is_empty() {
                return Some(n);
            }
        }
    }
    None
}

//// The game library an exe is installed in, by its path alone (no name
/// table, no web): a launcher's library folder, a launcher's marker file in a
/// folder above it, or a games folder of the user's. None = not in one.
pub fn library_of(path: &Path) -> Option<&'static str> {
    let p = norm(&path.to_string_lossy());
    if p.contains("/windows/system32/") || p.contains("/windows/syswow64/") {
        return None;
    }
    let has = |s: &str| p.contains(s);
    if has("/steamapps/common/") {
        return Some("Steam");
    }
    if has("/epic games/") || by_location(path, &cached("epic", epic_items)).is_some() {
        return Some("Epic Games");
    }
    if has("/gog games/") || has("/gog galaxy/games/") || by_location(path, &cached("gog", gog_items)).is_some() {
        return Some("GOG");
    }
    for (folder, lib) in [
        ("/riot games/", "Riot Games"),
        ("/ea games/", "EA app"),
        ("/ubisoft game launcher/games/", "Ubisoft Connect"),
        ("/xboxgames/", "Xbox"),
        ("/roblox/versions/", "Roblox"),
        ("/battle.net games/", "Battle.net"),
    ] {
        if has(folder) {
            return Some(lib);
        }
    }
    // A launcher's marker in a folder above the exe (at most 6 up, never the
    // drive root): Battle.net's .build.info, Xbox's MicrosoftGame.config, the
    // EA app's __Installer folder.
    for dir in path.ancestors().skip(1).take(6) {
        if dir.parent().is_none() {
            break;
        }
        if dir.join(".build.info").is_file() {
            return Some("Battle.net");
        }
        if dir.join("MicrosoftGame.config").is_file() {
            return Some("Xbox");
        }
        if dir.join("__Installer").is_dir() {
            return Some("EA app");
        }
    }
    folder_name(path).map(|_| "a games folder")
}

/// The name a launcher's manifest gives the game (Steam, Epic, GOG): never a
/// guess from a folder of the user's.
pub fn manifest_name(path: &Path) -> Option<String> {
    if let Some(n) = steam_name(path) {
        return Some(n);
    }
    if let Some(n) = by_location(path, &cached("epic", epic_items)) {
        return Some(n);
    }
    if !norm(&path.to_string_lossy()).contains("/windows/") {
        return by_location(path, &cached("gog", gog_items));
    }
    None
}

/// installdir -> appid for one Steam library (`<library>\steamapps`).
fn steam_ids(steamapps: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(steamapps) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().to_lowercase();
        if !(n.starts_with("appmanifest_") && n.ends_with(".acf")) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
        let pairs = acf_pairs(&text);
        let get = |k: &str| pairs.iter().find(|(key, _)| key == k).map(|(_, v)| v.clone());
        if let (Some(dir), Some(id)) = (get("installdir"), get("appid")) {
            out.push((dir.to_lowercase(), id));
        }
    }
    out
}

/// The Steam app id of an exe under `steamapps\common`.
pub fn steam_appid(path: &Path) -> Option<String> {
    let p = parts(path);
    let i = p.windows(2).position(|w| w[0] == "steamapps" && w[1] == "common")?;
    let dir = p.get(i + 2)?.clone();
    let steamapps: PathBuf = path.components().take(i + 1).collect();
    let ids = cached(&format!("steamid:{}", steamapps.to_string_lossy().to_lowercase()), || steam_ids(&steamapps));
    ids.into_iter().find(|(d, _)| *d == dir).map(|(_, id)| id).filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

/// The icon Steam keeps for the game in `librarycache\<appid>\<hash>.jpg`,
/// as the address Steam's own pages use for it.
pub fn steam_icon_in(librarycache: &Path, appid: &str) -> Option<String> {
    let rd = std::fs::read_dir(librarycache.join(appid)).ok()?;
    let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_lowercase()).collect();
    names.sort();
    let hash = names.into_iter().find_map(|n| {
        let h = n.strip_suffix(".jpg")?;
        (h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit())).then(|| h.to_string())
    })?;
    Some(format!("https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/{appid}/{hash}.jpg"))
}

/// The Steam icon of the game at `path`, when Steam has it on this PC.
pub fn steam_icon(path: &Path) -> Option<String> {
    let id = steam_appid(path)?;
    let p = parts(path);
    let i = p.windows(2).position(|w| w[0] == "steamapps" && w[1] == "common")?;
    let library: PathBuf = path.components().take(i).collect();
    let mut roots = vec![library];
    if let Some(r) = steam_root() {
        roots.push(r);
    }
    roots.iter().find_map(|r| steam_icon_in(&r.join("appcache").join("librarycache"), &id))
}

/// Where Steam is installed (its own registry value).
#[cfg(windows)]
fn steam_root() -> Option<PathBuf> {
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let mut buf = vec![0u16; 1024];
    let mut len = (buf.len() * 2) as u32;
    unsafe {
        RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(r"Software\Valve\Steam"), &HSTRING::from("SteamPath"), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len)).ok().ok()?;
    }
    let n = (len as usize / 2).saturating_sub(1).min(buf.len());
    let s = String::from_utf16_lossy(&buf[..n]);
    (!s.is_empty()).then(|| PathBuf::from(s))
}

#[cfg(not(windows))]
fn steam_root() -> Option<PathBuf> {
    None
}

/// location -> catalog item id from Epic's manifests.
fn epic_catalog_ids() -> Vec<(String, String)> {
    let base = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(base.join(r"Epic\EpicGamesLauncher\Data\Manifests")) else { return out };
    for e in rd.flatten() {
        if !e.file_name().to_string_lossy().to_lowercase().ends_with(".item") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        if let (Some(loc), Some(id)) = (v.get("InstallLocation").and_then(|x| x.as_str()), v.get("CatalogItemId").and_then(|x| x.as_str())) {
            out.push((norm(loc), id.to_string()));
        }
    }
    out
}

/// catalog item id -> its picture, from Epic's catalog cache (base64 JSON).
/// The square-ish pictures first: a card crops to a square.
pub fn epic_pictures(catcache_b64: &[u8]) -> Vec<(String, String)> {
    use base64::Engine;
    let clean: Vec<u8> = catcache_b64.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
    let Ok(json) = base64::engine::general_purpose::STANDARD.decode(clean) else { return Vec::new() };
    let Ok(serde_json::Value::Array(items)) = serde_json::from_slice::<serde_json::Value>(&json) else { return Vec::new() };
    let order = ["DieselSquareIcon", "Thumbnail", "DieselGameBoxTall", "OfferImageTall", "DieselGameBox", "OfferImageWide"];
    let mut out = Vec::new();
    for it in items {
        let Some(id) = it.get("id").and_then(|x| x.as_str()) else { continue };
        let Some(imgs) = it.get("keyImages").and_then(|x| x.as_array()) else { continue };
        let url_of = |t: &str| imgs.iter().find(|k| k.get("type").and_then(|x| x.as_str()) == Some(t)).and_then(|k| k.get("url")).and_then(|x| x.as_str());
        let url = order.iter().find_map(|t| url_of(t)).or_else(|| imgs.first().and_then(|k| k.get("url")).and_then(|x| x.as_str()));
        if let Some(u) = url.filter(|u| u.starts_with("https://")) {
            out.push((id.to_string(), u.to_string()));
        }
    }
    out
}

/// The Epic picture of the game at `path`, when Epic has it on this PC.
pub fn epic_icon(path: &Path) -> Option<String> {
    let ids = cached("epicid", epic_catalog_ids);
    let p = norm(&path.to_string_lossy());
    let id = ids.iter().filter(|(loc, _)| !loc.is_empty() && p.starts_with(&format!("{loc}/"))).max_by_key(|(loc, _)| loc.len()).map(|(_, id)| id.clone())?;
    let pics = cached("epicpic", || {
        let base = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        std::fs::read(base.join(r"Epic\EpicGamesLauncher\Data\Catalog\catcache.bin")).map(|b| epic_pictures(&b)).unwrap_or_default()
    });
    pics.into_iter().find(|(i, _)| *i == id).map(|(_, u)| u)
}

// The name a launcher gives the game whose exe is at `path`, if any.
pub fn name_for(path: &Path) -> Option<String> {
    if let Some(n) = steam_name(path) {
        return Some(n);
    }
    let p = norm(&path.to_string_lossy());
    let epic = cached("epic", epic_items);
    if let Some(n) = by_location(path, &epic) {
        return Some(n);
    }
    if !p.contains("/windows/") {
        let gog = cached("gog", gog_items);
        if let Some(n) = by_location(path, &gog) {
            return Some(n);
        }
    }
    folder_name(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steam_manifests_are_read_like_valve_writes_them() {
        let acf = "\"AppState\"\n{\n\t\"appid\"\t\t\"1245620\"\n\t\"name\"\t\t\"ELDEN RING\u{2122}\"\n\t\"installdir\"\t\t\"ELDEN RING\"\n\t\"x\"\t\"a \\\"quoted\\\" word\"\n}\n";
        let p = acf_pairs(acf);
        assert!(p.contains(&("appid".into(), "1245620".into())));
        assert!(p.contains(&("installdir".into(), "ELDEN RING".into())));
        assert!(p.contains(&("x".into(), "a \"quoted\" word".into())));
        assert_eq!(clean("ELDEN RING\u{2122}"), "ELDEN RING");
        assert_eq!(clean("  Tom Clancy\u{00ae}s   Rainbow Six "), "Tom Clancys Rainbow Six");
    }

    #[test]
    fn a_steam_library_names_its_games() {
        let dir = std::env::temp_dir().join(format!("lastshot-steam-test-{}", std::process::id()));
        let apps = dir.join("steamapps");
        std::fs::create_dir_all(apps.join("common").join("Hollow Knight")).unwrap();
        std::fs::write(apps.join("appmanifest_367520.acf"), "\"AppState\"\n{\n\t\"name\"\t\t\"Hollow Knight\u{00ae}\"\n\t\"installdir\"\t\t\"Hollow Knight\"\n}\n").unwrap();
        let exe = apps.join("common").join("Hollow Knight").join("hollow_knight.exe");
        assert_eq!(steam_name(&exe).as_deref(), Some("Hollow Knight"));
        // No manifest for a folder: the folder's own name.
        let other = apps.join("common").join("Some Game").join("bin").join("x.exe");
        assert_eq!(steam_name(&other).as_deref(), Some("Some Game"));
        assert_eq!(name_for(&exe).as_deref(), Some("Hollow Knight"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn epic_and_gog_locations_hold_their_games() {
        let items = vec![("d:/epic/fortnite".to_string(), "Fortnite".to_string()), ("d:/epic/fortnite/extra".to_string(), "Fortnite Extra".to_string())];
        assert_eq!(by_location(Path::new(r"D:\Epic\Fortnite\FortniteGame\Binaries\Win64\x.exe"), &items).as_deref(), Some("Fortnite"));
        assert_eq!(by_location(Path::new(r"D:\Epic\Fortnite\Extra\x.exe"), &items).as_deref(), Some("Fortnite Extra"), "the deepest location wins");
        assert_eq!(by_location(Path::new(r"D:\Epic\FortniteOther\x.exe"), &items), None, "a prefix of a folder name is not the folder");
    }

    #[test]
    fn games_roots_give_the_game_folder_and_skip_the_generic_ones() {
        assert_eq!(folder_name(Path::new(r"C:\Riot Games\VALORANT\live\ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe")).as_deref(), Some("VALORANT"));
        assert_eq!(folder_name(Path::new(r"C:\XboxGames\Starfield\Content\Starfield.exe")).as_deref(), Some("Starfield"));
        assert_eq!(folder_name(Path::new(r"D:\Games\Hades\x64\Hades.exe")).as_deref(), Some("Hades"));
        assert_eq!(folder_name(Path::new(r"C:\Program Files\Google\Chrome\Application\chrome.exe")), None, "not a games root: no guess");
        assert_eq!(folder_name(Path::new(r"D:\Games\game.exe")), None, "an exe right in the root names nothing");
        assert_eq!(folder_name(Path::new(r"C:\Program Files (x86)\Epic Games\Launcher\Portal\Binaries\Win32\EpicGamesLauncher.exe")), None, "a launcher is no game");
        assert_eq!(folder_name(Path::new(r"C:\Riot Games\Riot Client\RiotClientServices.exe")), None);
    }
}
