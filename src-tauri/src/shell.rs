//! The app's windows and their tabs, like browser tabs.
//!
//! - Every app window runs the same page (`App`), showing the tabs it holds.
//!   "main" is the first window and always keeps at least one tab; others are
//!   labelled `shell-<n>`.
//! - A tab dragged out of a tab strip becomes a window of its own; dragged
//!   onto another window's strip it docks there. Closing a window docks its
//!   tabs back into the main window. The menus offer the same for keyboards.
//! - The layout (which window holds which tabs, where each window was, and
//!   whether it was maximised) is kept in the settings and restored when the
//!   main window opens.
//! - Window places are physical pixels for the position (so a window comes
//!   back on its own monitor) and logical pixels for the size (so it keeps
//!   its size across DPI). Places off every screen are not reused.
//!
//! Also here: bringing a window to the front without tricks (no injected
//! keys) and the UI scale of the app windows.

use std::collections::{BTreeMap, HashMap};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::commands::AppState;

/// Every window hears the layout whenever it changes (payload: ShellLayout).
pub const EVT_SHELL: &str = "lastshot://shell";
/// Sent to one window while a tab is dragged over its strip
/// (payload: insert index, or null when the tab left).
pub const EVT_HINT: &str = "lastshot://shell-hint";
pub const MAIN: &str = "main";
pub const PREFIX: &str = "shell-";

const MIN_W: f64 = 720.0;
const MIN_H: f64 = 480.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ShellLayout {
    pub windows: Vec<ShellWin>,
    /// Pinned tabs: first in their window, icon only, no close button.
    pub pinned: Vec<String>,
    /// Every open tab by id: the page it shows and where it was before.
    pub tabs: BTreeMap<String, Tab>,
    /// Old layouts (built-in tabs the user closed): read once, never written.
    #[serde(skip_serializing)]
    pub hidden: Vec<String>,
    /// Old layouts (viewer and new-tab pages): read once, never written.
    #[serde(skip_serializing)]
    pub docs: BTreeMap<String, TabDoc>,
}

/// A tab, like a browser tab: one page at a time, with back and forward.
/// `address` is always `history[at]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Tab {
    /// A file or folder path, or `lastshot://<page>[/<more>]`.
    pub address: String,
    pub history: Vec<String>,
    pub at: usize,
}

impl Tab {
    pub fn at(address: &str) -> Tab {
        Tab { address: address.into(), history: vec![address.into()], at: 0 }
    }
    /// The tab goes somewhere new (`replace`: instead of where it is, like a
    /// redirect). Going somewhere after going back drops the steps ahead.
    pub fn visit(&mut self, address: &str, replace: bool) -> bool {
        if self.address == address {
            return false;
        }
        if replace {
            if let Some(h) = self.history.get_mut(self.at) {
                *h = address.into();
            }
        } else {
            self.history.truncate(self.at + 1);
            self.history.push(address.into());
            if self.history.len() > HISTORY_MAX {
                let cut = self.history.len() - HISTORY_MAX;
                self.history.drain(..cut);
            }
            self.at = self.history.len() - 1;
        }
        self.address = address.into();
        true
    }
    /// Back (-1), forward (1), or several steps. False when there is nothing there.
    pub fn go(&mut self, delta: i64) -> bool {
        let to = self.at as i64 + delta;
        if delta == 0 || to < 0 || to >= self.history.len() as i64 {
            return false;
        }
        self.at = to as usize;
        self.address = self.history[self.at].clone();
        true
    }
    fn fixed(mut self) -> Tab {
        if self.history.is_empty() || self.at >= self.history.len() || self.history[self.at] != self.address {
            if let Some(i) = self.history.iter().rposition(|h| h == &self.address) {
                self.at = i;
            } else {
                self.history = vec![self.address.clone()];
                self.at = 0;
            }
        }
        self
    }
}

const HISTORY_MAX: usize = 50;
pub const HOME: &str = "lastshot://home";

/// What an old layout's run-time tab showed (read once, converted to a [`Tab`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TabDoc {
    pub kind: String,
    pub path: String,
    pub title: String,
}

/// Where `open` puts a page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Where {
    /// In the tab it was opened from (that tab's history gets a step).
    Here,
    /// A new tab after the one it was opened from, shown.
    Tab,
    /// A new tab after the one it was opened from, behind it.
    Background,
    /// A window of its own.
    Window,
}

/// The page an address shows, as far as the shell cares: its instance
/// rule. Settings, Studio, Audio and the Editor exist once in the app (one
/// state each); a file or folder is shown by one tab (opening it again goes
/// to that tab); Home is the new-tab page and opens as often as asked.
pub fn instance_key(address: &str) -> Option<String> {
    let a = address.trim();
    if let Some(rest) = a.strip_prefix("lastshot://") {
        // A search's own Files tab ("results in a new tab"): one per ask, like Home.
        if rest.to_ascii_lowercase().starts_with("clips/find/") {
            return None;
        }
        let page = rest.split(['/', '#', '?']).next().unwrap_or("").to_ascii_lowercase();
        return match page.as_str() {
            "" | "home" => None,
            "settings" | "studio" | "audio" | "editor" => Some(page),
            _ => Some(format!("lastshot://{}", rest.trim_end_matches('/').to_ascii_lowercase())),
        };
    }
    if a.to_ascii_lowercase().ends_with(".lsproj") {
        return Some("editor".into());
    }
    Some(a.replace('/', "\\").trim_end_matches('\\').to_lowercase())
}

/// The heavy modules: off until something asks for them (or the setting
/// "Start with Lastshot" has them), then loaded until Lastshot quits.
pub const HEAVY: [&str; 2] = ["editor", "studio"];

/// The heavy module an address needs, if any.
pub fn heavy_module(address: &str) -> Option<&'static str> {
    let k = instance_key(address)?;
    HEAVY.iter().copied().find(|m| *m == k)
}

impl ShellLayout {
    /// The heavy modules that have a tab now.
    pub fn heavy_present(&self) -> Vec<&'static str> {
        let mut v: Vec<&'static str> = self.tabs.values().filter_map(|t| heavy_module(&t.address)).collect();
        v.sort_unstable();
        v.dedup();
        v
    }

    /// This layout without the tabs of heavy modules that are not in `on`
    /// (a restart closes them; they load again when asked for).
    pub fn without_heavy_off(&self, on: &[String]) -> ShellLayout {
        let mut l = self.normalized();
        let off = |a: &str| heavy_module(a).is_some_and(|m| !on.iter().any(|x| x == m));
        let gone: Vec<String> = l.tabs.iter().filter(|(_, t)| off(&t.address)).map(|(id, _)| id.clone()).collect();
        for id in &gone {
            l.tabs.remove(id);
        }
        for w in &mut l.windows {
            w.tabs.retain(|t| !gone.contains(t));
        }
        l.pinned.retain(|p| !gone.contains(p));
        l.normalized()
    }
}

/// A request that waited for the user's answer to "The Editor is off. Turn it on?".
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleAsk {
    pub module: String,
    pub address: String,
    pub at: Where,
    pub from: Option<String>,
    pub after: Option<String>,
}

/// What `open` returns when the page's module is off: the user is asked instead.
pub const MODULE_OFF: &str = "module-off";
const EVT_MODULE_ASK: &str = "module-ask";
static LOADED: Mutex<Vec<String>> = Mutex::new(Vec::new());
static ASKS: Mutex<Vec<ModuleAsk>> = Mutex::new(Vec::new());

fn module_on(app: &AppHandle, module: &str) -> bool {
    if LOADED.lock().iter().any(|m| m == module) {
        return true;
    }
    let Some(state) = app.try_state::<AppState>() else { return true };
    let s = state.settings.read();
    s.start_modules.as_ref().is_some_and(|v| v.iter().any(|m| m == module)) || s.shell.heavy_present().contains(&module)
}

/// Every way to a heavy page (tabs, tray, command line, a project file, the
/// hub, Home) passes here. Off: the request waits, the main window comes up
/// and asks; it never falls back to another page. Returns whether to go on.
fn gate(app: &AppHandle, address: &str, at: Where, from: Option<&str>, after: Option<&str>) -> bool {
    let Some(m) = heavy_module(address) else { return true };
    if module_on(app, m) {
        return true;
    }
    {
        let mut a = ASKS.lock();
        a.retain(|x| !(x.module == m && x.address == address));
        a.push(ModuleAsk { module: m.into(), address: address.into(), at, from: from.map(String::from), after: after.map(String::from) });
    }
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = show_window(&h, MAIN).await;
        let _ = h.emit(EVT_MODULE_ASK, ());
    });
    false
}

/// Whether `module` is on; when it is off, asks the user (the request opens
/// the page in the background once they turn it on). For a send that does not
/// show the page itself (a clip sent to the Editor's bin).
#[tauri::command]
pub fn module_need(app: AppHandle, module: String) -> bool {
    match HEAVY.iter().find(|m| **m == module) {
        Some(m) => gate(&app, &format!("lastshot://{m}"), Where::Background, None, None),
        None => true,
    }
}

/// The requests waiting for an answer (taken: asked once).
#[tauri::command]
pub fn module_asks() -> Vec<ModuleAsk> {
    std::mem::take(&mut *ASKS.lock())
}

/// "Turn on": the module loads and stays until Lastshot quits; `always` also
/// keeps it in "Start with Lastshot".
#[tauri::command]
pub fn module_turn_on(app: AppHandle, module: String, always: bool) -> Result<(), String> {
    if !HEAVY.contains(&module.as_str()) {
        return Err(format!("Unknown module: {module}"));
    }
    {
        let mut l = LOADED.lock();
        if !l.contains(&module) {
            l.push(module.clone());
        }
    }
    if always {
        if let Some(state) = app.try_state::<AppState>() {
            let mut s = state.settings.write();
            let mut v = s.start_modules.clone().unwrap_or_default();
            if !v.contains(&module) {
                v.push(module);
            }
            s.start_modules = Some(v);
        }
        save_now(&app);
    }
    Ok(())
}

/// Old built-in tab ids and the page each one showed.
fn legacy_address(id: &str) -> Option<String> {
    ["home", "clips", "editor", "studio", "audio", "settings"].contains(&id).then(|| format!("lastshot://{id}"))
}

/// A closed tab, for "Reopen closed tab".
#[derive(Debug, Clone, PartialEq)]
pub struct ClosedTab {
    pub id: String,
    pub tab: Tab,
    pub window: String,
    pub index: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ShellWin {
    pub label: String,
    pub tabs: Vec<String>,
    pub active: String,
    pub place: Option<Place>,
}

/// Position in physical pixels, size in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Place {
    pub x: i32,
    pub y: i32,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

pub fn is_shell_label(label: &str) -> bool {
    label == MAIN || label.strip_prefix(PREFIX).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

pub fn clamp_scale(v: f64) -> f64 {
    if !v.is_finite() {
        return 1.0;
    }
    (v.clamp(0.5, 2.0) * 100.0).round() / 100.0
}

// ---------------------------------------------------------------------------
// Layout rules (pure)
// ---------------------------------------------------------------------------

impl ShellLayout {
    /// Every tab in exactly one window with a page, the main window first and
    /// never empty (Home), empty windows dropped, an active tab in each
    /// window. Old layouts (built-in tabs, docs) are converted here.
    pub fn normalized(&self) -> ShellLayout {
        let mut tabs: BTreeMap<String, Tab> = BTreeMap::new();
        let mut seen = std::collections::HashSet::new();
        let main = self.windows.iter().find(|w| w.label == MAIN).cloned().unwrap_or_else(|| ShellWin { label: MAIN.into(), ..Default::default() });
        let mut labels = std::collections::HashSet::new();
        let mut out: Vec<ShellWin> = vec![];
        for w in std::iter::once(&main).chain(self.windows.iter().filter(|w| w.label != MAIN)) {
            if !is_shell_label(&w.label) || !labels.insert(w.label.clone()) {
                continue;
            }
            let mut ids = vec![];
            for id in &w.tabs {
                if !seen.insert(id.clone()) {
                    continue;
                }
                let tab = if let Some(t) = self.tabs.get(id) {
                    Some(t.clone())
                } else if let Some(d) = self.docs.get(id) {
                    match d.kind.as_str() {
                        "viewer" if !d.path.is_empty() => Some(Tab::at(&d.path)),
                        "newtab" => Some(Tab::at(HOME)),
                        _ => None,
                    }
                } else {
                    legacy_address(id).map(|a| Tab::at(&a))
                };
                if let Some(t) = tab.filter(|t| !t.address.trim().is_empty()) {
                    tabs.insert(id.clone(), t.fixed());
                    ids.push(id.clone());
                }
            }
            out.push(ShellWin { tabs: ids, ..w.clone() });
        }
        // The main window always has a tab: Home.
        if out[0].tabs.is_empty() {
            let id = next_id(&tabs);
            tabs.insert(id.clone(), Tab::at(HOME));
            out[0].tabs.push(id);
        }
        let mut pinned: Vec<String> = vec![];
        for p in &self.pinned {
            if tabs.contains_key(p) && !pinned.contains(p) {
                pinned.push(p.clone());
            }
        }
        let mut windows = vec![out.remove(0)];
        windows.extend(out.into_iter().filter(|w| !w.tabs.is_empty()));
        for w in &mut windows {
            // Pinned tabs first, in their order.
            let (mut a, b): (Vec<String>, Vec<String>) = w.tabs.iter().cloned().partition(|t| pinned.contains(t));
            a.extend(b);
            w.tabs = a;
            if !w.tabs.contains(&w.active) {
                w.active = w.tabs.first().cloned().unwrap_or_default();
            }
        }
        ShellLayout { windows, pinned, tabs, hidden: vec![], docs: BTreeMap::new() }
    }

    /// A new install: Lastshot opens with Home.
    pub fn first_run() -> ShellLayout {
        ShellLayout::default().normalized()
    }

    pub fn knows(&self, tab: &str) -> bool {
        self.tabs.contains_key(tab)
    }

    /// The tab that shows `address` under its instance rule, if one is open.
    pub fn showing(&self, address: &str) -> Option<String> {
        let key = instance_key(address)?;
        // Any library place (lastshot://clips, /all, /starred...: "All clips"
        // in the hub, View all clips on Home) goes to the Clips tab: one
        // whose address is a library place, else a pinned Clips tab that is
        // in a folder. The caller's address then takes it to that place.
        let clips = key == "lastshot://clips" || key.starts_with("lastshot://clips/");
        let all = || self.windows.iter().flat_map(|w| w.tabs.iter()).filter_map(|t| Some((t, self.tabs.get(t)?.address.as_str())));
        let found = all().find(|(_, a)| instance_key(a).as_deref() == Some(key.as_str()));
        let found = found.or_else(|| all().find(|(_, a)| clips && instance_key(a).is_some_and(|k| k == "lastshot://clips" || k.starts_with("lastshot://clips/"))));
        let found = found.or_else(|| {
            all().find(|(t, a)| clips && self.pinned.iter().any(|p| p == *t) && !a.starts_with("lastshot:") && !a.starts_with(r"\\") && std::path::Path::new(a).is_dir())
        });
        found.map(|(t, _)| t.clone())
    }

    /// Opens `address` (see [`Where`]) from tab `from` in window `label`
    /// (a new window gets `label`; `after`: insert after that tab, else
    /// after `from`). A page that may exist once goes to the tab that has it.
    /// Returns (tab id, window label).
    pub fn open(&mut self, address: &str, at: Where, from: Option<&str>, label: &str, after: Option<&str>) -> Result<(String, String), String> {
        self.open_dup(address, at, from, label, after, false)
    }

    /// `open`, and with `dup` a file, folder, library place or Settings page
    /// that is already open gets ANOTHER tab (a new-tab gesture with the
    /// setting "open it again"). The Editor, Studio and Audio exist once.
    pub fn open_dup(&mut self, address: &str, at: Where, from: Option<&str>, label: &str, after: Option<&str>, dup: bool) -> Result<(String, String), String> {
        let address = address.trim();
        let dup = dup && !matches!(instance_key(address).as_deref(), Some("editor" | "studio" | "audio"));
        if address.is_empty() {
            return Err("Nothing to open.".into());
        }
        if !is_shell_label(label) {
            return Err(format!("Unknown window: {label}"));
        }
        // Already open: that tab shows it (at this address, when it is the
        // same page somewhere else, like another Settings section).
        if let Some(t) = self.showing(address).filter(|_| !dup) {
            // A bare page (lastshot://settings, lastshot://clips) just shows
            // that tab where it is; anything more goes there.
            let bare = address.trim().strip_prefix("lastshot://").is_some_and(|r| !r.trim_end_matches('/').contains(['/', '#', '?']));
            if let Some(x) = self.tabs.get_mut(&t).filter(|_| !bare && at != Where::Background) {
                x.visit(address, false);
            }
            let host = self.host_of(&t).unwrap_or(MAIN).to_string();
            // A background open (Ctrl+click, middle-click) never switches tabs.
            if at != Where::Background {
                self.set_active(&host, &t);
            }
            return Ok((t, host));
        }
        if at == Where::Here {
            if let Some(f) = from.filter(|f| self.knows(f)) {
                self.tabs.get_mut(f).expect("known").visit(address, false);
                let host = self.host_of(f).unwrap_or(MAIN).to_string();
                self.set_active(&host, f);
                return Ok((f.to_string(), host));
            }
        }
        let host = if at == Where::Window {
            label.to_string()
        } else {
            from.and_then(|f| self.host_of(f)).map(str::to_string).unwrap_or_else(|| label.to_string())
        };
        if self.win(&host).is_none() {
            self.windows.push(ShellWin { label: host.clone(), ..Default::default() });
        }
        let id = next_id(&self.tabs);
        self.tabs.insert(id.clone(), Tab::at(address));
        let w = self.win_mut(&host).expect("just added");
        let anchor = after.or(from);
        let i = anchor.and_then(|a| w.tabs.iter().position(|t| t == a)).map(|i| i + 1).unwrap_or(w.tabs.len());
        w.tabs.insert(i, id.clone());
        if at != Where::Background || w.tabs.len() == 1 {
            w.active = id.clone();
        }
        Ok((id, host))
    }

    /// The page in `tab` moved on (a folder, a section, the next clip).
    pub fn navigate(&mut self, tab: &str, address: &str, replace: bool) -> Result<bool, String> {
        let t = self.tabs.get_mut(tab).ok_or_else(|| format!("Unknown tab: {tab}"))?;
        if address.trim().is_empty() {
            return Err("Nothing to open.".into());
        }
        Ok(t.visit(address.trim(), replace))
    }

    /// Back and forward in `tab`.
    pub fn go(&mut self, tab: &str, delta: i64) -> Result<bool, String> {
        Ok(self.tabs.get_mut(tab).ok_or_else(|| format!("Unknown tab: {tab}"))?.go(delta))
    }

    /// Closes `tab`. The main window keeps one tab: its last one turns into
    /// Home (nothing happens when it already is a fresh Home). Returns what is
    /// needed to reopen it.
    pub fn close_tab(&mut self, tab: &str) -> Result<ClosedTab, String> {
        let host = self.host_of(tab).ok_or_else(|| format!("Unknown tab: {tab}"))?.to_string();
        let t = self.tabs.get(tab).cloned().unwrap_or_default();
        if host == MAIN && self.win(MAIN).is_some_and(|w| w.tabs.len() <= 1) {
            if t.address == HOME && t.history.len() <= 1 {
                return Err("This is the last tab.".into());
            }
            self.tabs.insert(tab.into(), Tab::at(HOME));
            return Ok(ClosedTab { id: tab.into(), tab: t, window: host, index: 0 });
        }
        let w = self.win_mut(&host).expect("host");
        let index = w.tabs.iter().position(|x| x == tab).unwrap_or(0);
        w.tabs.remove(index);
        if w.active == tab {
            // Like browsers: the tab to the right, else the one to the left.
            let i = index.min(w.tabs.len().saturating_sub(1));
            w.active = w.tabs.get(i).cloned().unwrap_or_default();
        }
        self.windows.retain(|w| w.label == MAIN || !w.tabs.is_empty());
        self.pinned.retain(|p| p != tab);
        self.tabs.remove(tab);
        Ok(ClosedTab { id: tab.into(), tab: t, window: host, index })
    }

    /// Brings a closed tab back where it was (or in the main window), active,
    /// with its history. When its page is open again meanwhile (a page that
    /// exists once), that tab shows. Returns (tab id, window).
    pub fn reopen(&mut self, c: &ClosedTab) -> (String, String) {
        if instance_key(&c.tab.address).is_some() {
            if let Some(t) = self.showing(&c.tab.address) {
                let host = self.host_of(&t).unwrap_or(MAIN).to_string();
                self.set_active(&host, &t);
                return (t, host);
            }
        }
        let label = if self.win(&c.window).is_some() { c.window.clone() } else { MAIN.to_string() };
        // The main window's last tab turned into Home: it becomes this again.
        if let Some(w) = self.win(&label) {
            if w.tabs.len() == 1 && w.tabs[0] == c.id && self.tabs.get(&c.id).is_some_and(|t| t.address == HOME && t.history.len() <= 1) {
                self.tabs.insert(c.id.clone(), c.tab.clone());
                return (c.id.clone(), label);
            }
        }
        let id = if self.tabs.contains_key(&c.id) { next_id(&self.tabs) } else { c.id.clone() };
        self.tabs.insert(id.clone(), c.tab.clone());
        let w = self.win_mut(&label).expect("main or an open window");
        let i = c.index.min(w.tabs.len());
        w.tabs.insert(i, id.clone());
        w.active = id.clone();
        (id, label)
    }

    /// A copy of `tab` (its history too) right after it.
    pub fn duplicate(&mut self, tab: &str) -> Result<String, String> {
        let t = self.tabs.get(tab).cloned().ok_or_else(|| format!("Unknown tab: {tab}"))?;
        if instance_key(&t.address).is_some_and(|k| !k.contains('\\') && !k.starts_with("lastshot://clips")) {
            return Err("This page is open once.".into());
        }
        let host = self.host_of(tab).unwrap_or(MAIN).to_string();
        let id = next_id(&self.tabs);
        self.tabs.insert(id.clone(), t);
        let w = self.win_mut(&host).expect("host");
        let i = w.tabs.iter().position(|x| x == tab).map(|i| i + 1).unwrap_or(w.tabs.len());
        w.tabs.insert(i, id.clone());
        w.active = id.clone();
        Ok(id)
    }

    pub fn set_pinned(&mut self, tab: &str, on: bool) -> bool {
        let has = self.pinned.iter().any(|p| p == tab);
        if on == has || self.host_of(tab).is_none() {
            return false;
        }
        if on {
            self.pinned.push(tab.into());
        } else {
            self.pinned.retain(|p| p != tab);
        }
        true
    }

    pub fn win(&self, label: &str) -> Option<&ShellWin> {
        self.windows.iter().find(|w| w.label == label)
    }

    fn win_mut(&mut self, label: &str) -> Option<&mut ShellWin> {
        self.windows.iter_mut().find(|w| w.label == label)
    }

    pub fn host_of(&self, tab: &str) -> Option<&str> {
        self.windows.iter().find(|w| w.tabs.iter().any(|t| t == tab)).map(|w| w.label.as_str())
    }

    /// The next free `shell-<n>` label.
    pub fn new_label(&self, taken: &[String]) -> String {
        (2..)
            .map(|n| format!("{PREFIX}{n}"))
            .find(|l| self.win(l).is_none() && !taken.contains(l))
            .unwrap_or_else(|| format!("{PREFIX}x"))
    }

    /// Moves `tab` into window `to` (made when missing) at `index` (end when
    /// None) and makes it active there. The main window keeps one tab.
    pub fn move_tab(&mut self, tab: &str, to: &str, index: Option<usize>) -> Result<(), String> {
        if !self.knows(tab) {
            return Err(format!("Unknown tab: {tab}"));
        }
        if !is_shell_label(to) {
            return Err(format!("Unknown window: {to}"));
        }
        let from = self.host_of(tab).map(str::to_string);
        if from.as_deref() == Some(MAIN) && to != MAIN && self.win(MAIN).is_some_and(|w| w.tabs.len() <= 1) {
            return Err("The main window keeps at least one tab.".into());
        }
        let mut old_index = None;
        if let Some(f) = from.as_deref().and_then(|f| self.win_mut(f)) {
            old_index = f.tabs.iter().position(|t| t == tab);
            f.tabs.retain(|t| t != tab);
            if f.active == tab {
                let i = old_index.unwrap_or(0).min(f.tabs.len().saturating_sub(1));
                f.active = f.tabs.get(i).cloned().unwrap_or_default();
            }
        }
        if self.win(to).is_none() {
            self.windows.push(ShellWin { label: to.into(), ..Default::default() });
        }
        let w = self.win_mut(to).expect("just added");
        let mut i = index.unwrap_or(w.tabs.len()).min(w.tabs.len());
        // Moving within the same window: the index was counted with the tab still in.
        if from.as_deref() == Some(to) && old_index.is_some_and(|o| o < i) && index.is_some() {
            i = i.saturating_sub(1).min(w.tabs.len());
        }
        w.tabs.insert(i, tab.into());
        w.active = tab.into();
        self.windows.retain(|w| w.label == MAIN || !w.tabs.is_empty());
        Ok(())
    }

    /// A window closes: its tabs go back to the end of the main window.
    pub fn dock_all(&mut self, label: &str) {
        if label == MAIN {
            return;
        }
        let Some(pos) = self.windows.iter().position(|w| w.label == label) else { return };
        let w = self.windows.remove(pos);
        if let Some(m) = self.win_mut(MAIN) {
            m.tabs.extend(w.tabs);
        }
    }

    pub fn set_active(&mut self, label: &str, tab: &str) -> bool {
        match self.win_mut(label) {
            Some(w) if w.tabs.iter().any(|t| t == tab) && w.active != tab => {
                w.active = tab.into();
                true
            }
            _ => false,
        }
    }

    /// New order for a window's tabs (must be the same set).
    pub fn reorder(&mut self, label: &str, tabs: &[String]) -> bool {
        let Some(w) = self.win_mut(label) else { return false };
        let mut a = w.tabs.clone();
        let mut b = tabs.to_vec();
        a.sort();
        b.sort();
        if a != b || w.tabs == tabs {
            return false;
        }
        w.tabs = tabs.to_vec();
        true
    }
}

/// A free tab id (`t<n>`).
fn next_id(tabs: &BTreeMap<String, Tab>) -> String {
    (1..).map(|n| format!("t{n}")).find(|id| !tabs.contains_key(id)).unwrap_or_else(|| "t-x".into())
}

/// A place whose title bar is on some screen (an unplugged monitor is not reused).
pub fn place_visible(p: &Place, screens: &[(i32, i32, u32, u32)]) -> bool {
    if !(p.width >= 200.0 && p.height >= 150.0) {
        return false;
    }
    let (px, py) = (p.x as i64 + 60, p.y as i64 + 16);
    screens.iter().any(|&(x, y, w, h)| px >= x as i64 && px < x as i64 + w as i64 && py >= y as i64 && py < y as i64 + h as i64)
}

/// Where a window goes so its tab strip can be reached: `win` is (x, y, w, h)
/// in physical pixels, `screens` the work areas. A window whose strip (its
/// top `strip` px, at least 160 px of it) is on a screen stays; else it moves
/// onto the nearest screen, whole when it fits. None = it is fine as it is.
pub fn on_screen_place(win: (i32, i32, i32, i32), screens: &[(i32, i32, i32, i32)], strip: i32) -> Option<(i32, i32)> {
    let (x, y, w, h) = win;
    let visible = |&(sx, sy, sw, sh): &(i32, i32, i32, i32)| {
        let left = x.max(sx);
        let right = (x + w).min(sx + sw);
        let top = y.max(sy);
        let bottom = (y + strip).min(sy + sh);
        right - left >= 160.min(w) && bottom - top >= strip.min(h) / 2 && y >= sy
    };
    if screens.is_empty() || screens.iter().any(visible) {
        return None;
    }
    // The nearest screen to the window's top middle.
    let (mx, my) = (x + w / 2, y + strip / 2);
    let dist = |&(sx, sy, sw, sh): &(i32, i32, i32, i32)| {
        let dx = if mx < sx { sx - mx } else if mx > sx + sw { mx - sx - sw } else { 0 };
        let dy = if my < sy { sy - my } else if my > sy + sh { my - sy - sh } else { 0 };
        (dx as i64).pow(2) + (dy as i64).pow(2)
    };
    let &(sx, sy, sw, sh) = screens.iter().min_by_key(|s| dist(s))?;
    let nx = x.clamp(sx, (sx + sw - w).max(sx));
    let ny = y.clamp(sy, (sy + sh - h).max(sy));
    Some((nx, ny))
}

/// Insert index for a point `x` (any unit) over tabs given as (left, right).
pub fn insert_index(tabs: &[(f64, f64)], x: f64) -> usize {
    tabs.iter().filter(|(l, r)| (l + r) / 2.0 < x).count()
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// Tab strips as each window reported them (CSS px in its client area).
#[derive(Debug, Clone, Default)]
struct Strip {
    rect: (f64, f64, f64, f64),
    tabs: Vec<(f64, f64)>,
}

static STRIPS: Mutex<Option<HashMap<String, Strip>>> = Mutex::new(None);
static HINTED: Mutex<Option<String>> = Mutex::new(None);
static TEST_CURSOR: Mutex<Option<(i32, i32)>> = Mutex::new(None);
/// Labels of windows being made (so two quick tear-outs never pick one label).
static MAKING: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn test_instance() -> bool {
    std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1")
}

fn layout(app: &AppHandle) -> ShellLayout {
    app.try_state::<AppState>().map(|s| s.settings.read().shell.normalized()).unwrap_or_else(|| ShellLayout::default().normalized())
}

fn ui_scale(app: &AppHandle) -> f64 {
    app.try_state::<AppState>().map(|s| clamp_scale(s.settings.read().ui_scale)).unwrap_or(1.0)
}

/// Changes the layout, announces it and (when `save`) writes the settings.
fn change(app: &AppHandle, save: bool, f: impl FnOnce(&mut ShellLayout) -> Result<bool, String>) -> Result<ShellLayout, String> {
    let state = app.try_state::<AppState>().ok_or("not ready")?;
    let (out, changed) = {
        let mut s = state.settings.write();
        let mut l = s.shell.normalized();
        let changed = f(&mut l)?;
        let l = l.normalized();
        let changed = changed || l != s.shell;
        s.shell = l.clone();
        (l, changed)
    };
    if changed {
        let _ = app.emit(EVT_SHELL, &out);
        if save {
            save_now(app);
        }
    }
    Ok(out)
}

/// Writes the settings (the layout with them).
pub fn save_now(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let s = state.settings.read().clone();
        if let Err(e) = s.save() {
            log::warn!("[shell] could not save the window layout: {e}");
        }
    }
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

fn screens(app: &AppHandle) -> Vec<(i32, i32, u32, u32)> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| (m.position().x, m.position().y, m.size().width, m.size().height))
        .collect()
}

/// The cursor in physical pixels (a test copy may set a pretend cursor).
pub fn cursor(app: &AppHandle) -> Option<(i32, i32)> {
    // Test copies use the pretend cursor only: a test window must never
    // follow the user's mouse onto the screen.
    if crate::startup::test_offscreen() {
        return *TEST_CURSOR.lock();
    }
    app.cursor_position().ok().map(|p| (p.x.round() as i32, p.y.round() as i32))
}

/// Each screen's work area (no taskbar), physical pixels.
fn work_areas(app: &AppHandle) -> Vec<(i32, i32, i32, i32)> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{BOOL, LPARAM, RECT};
        use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
        unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
            let out = &mut *(data.0 as *mut Vec<(i32, i32, i32, i32)>);
            let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(m, &mut mi).as_bool() {
                let r = mi.rcWork;
                out.push((r.left, r.top, r.right - r.left, r.bottom - r.top));
            }
            true.into()
        }
        let mut out: Vec<(i32, i32, i32, i32)> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut out as *mut _ as isize));
        }
        if !out.is_empty() {
            return out;
        }
    }
    screens(app).into_iter().map(|(x, y, w, h)| (x, y, w as i32, h as i32)).collect()
}

/// The size (and minimum size) a window may have on a work area of
/// `work_w` x `work_h` physical pixels at `scale`: never more than 96% of it,
/// so a 1366x768 laptop at 150% (910x512 logical) still gets a whole window
/// with its title bar and bottom edge on the screen. Logical in and out.
pub fn fit_logical(work_w: f64, work_h: f64, scale: f64, size: (f64, f64), min: (f64, f64)) -> ((f64, f64), (f64, f64)) {
    let s = if scale > 0.0 { scale } else { 1.0 };
    let (mw, mh) = ((work_w / s * 0.96).floor(), (work_h / s * 0.96).floor());
    ((size.0.min(mw), size.1.min(mh)), (min.0.min(mw), min.1.min(mh)))
}

/// `fit_logical` for the main screen's work area (or the one the cursor is on).
pub fn fit_to_work_area(app: &AppHandle, size: (f64, f64), min: (f64, f64)) -> ((f64, f64), (f64, f64)) {
    let Some(m) = app.primary_monitor().ok().flatten() else { return (size, min) };
    let (px, py) = (m.position().x, m.position().y);
    let area = work_areas(app).into_iter().find(|&(x, y, w, h)| px >= x && px < x + w && py >= y && py < y + h);
    match area {
        Some((_, _, w, h)) => fit_logical(w as f64, h as f64, m.scale_factor(), size, min),
        None => (size, min),
    }
}

/// Moves a window back where its tab strip can be reached (after a drop, a
/// restore, a screen unplugged). Never for test copies (they live off-screen).
pub fn keep_on_screen(app: &AppHandle, win: &WebviewWindow) {
    if crate::startup::test_offscreen() || win.is_minimized().unwrap_or(false) || win.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(p), Ok(sz)) = (win.outer_position(), win.outer_size()) else { return };
    let strip = (40.0 * win.scale_factor().unwrap_or(1.0)).round() as i32;
    if let Some((x, y)) = on_screen_place((p.x, p.y, sz.width as i32, sz.height as i32), &work_areas(app), strip) {
        log::info!("[shell] {} was out of reach at {},{}: moved to {x},{y}", win.label(), p.x, p.y);
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

/// "Bring all windows here": every Lastshot window onto the screen under the
/// mouse, shown, a little apart so each strip can be seen.
#[tauri::command]
pub fn shell_gather(app: AppHandle) {
    let l = layout(&app);
    let (cx, cy) = cursor(&app).unwrap_or((100, 100));
    let areas = work_areas(&app);
    let Some(&(sx, sy, sw, sh)) = areas.iter().find(|&&(x, y, w, h)| cx >= x && cx < x + w && cy >= y && cy < y + h).or(areas.first()) else {
        return;
    };
    let n = l.windows.len() as i32;
    for (i, w) in l.windows.iter().enumerate() {
        let Some(win) = app.get_webview_window(&w.label) else { continue };
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        }
        let sz = win.outer_size().map(|s| (s.width as i32, s.height as i32)).unwrap_or((1100, 760));
        let (w0, h0) = (sz.0.min(sw), sz.1.min(sh));
        if (w0, h0) != sz {
            let _ = win.set_size(tauri::PhysicalSize::new(w0 as u32, h0 as u32));
        }
        // Cascaded around the middle, 36 px apart.
        let step = 36 * i as i32 - 18 * (n - 1);
        let x = sx + ((sw - w0) / 2 + step).clamp(0, (sw - w0).max(0));
        let y = sy + ((sh - h0) / 2 + step).clamp(0, (sh - h0).max(0));
        if !crate::startup::test_offscreen() {
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
        if w.label == MAIN {
            crate::startup::show_main(&app);
        } else {
            bring_to_front(&win);
        }
    }
}

/// While a tab is dragged: resting over the taskbar for half a second
/// brings the main window up (also from the tray), so the tab can be
/// dropped on its strip, like a drag over a taskbar button.
static OVER_TASKBAR: Mutex<Option<(std::time::Instant, bool)>> = Mutex::new(None);

fn taskbar_hover(app: &AppHandle, dragged: &str) {
    let Some((cx, cy)) = cursor(app) else { return };
    let on_screen = screens(app).iter().any(|&(x, y, w, h)| cx >= x && cx < x + w as i32 && cy >= y && cy < y + h as i32);
    let in_work = work_areas(app).iter().any(|&(x, y, w, h)| cx >= x && cx < x + w && cy >= y && cy < y + h);
    let mut over = OVER_TASKBAR.lock();
    if !(on_screen && !in_work) || dragged == MAIN {
        *over = None;
        return;
    }
    let (since, done) = *over.get_or_insert((std::time::Instant::now(), false));
    if done || since.elapsed() < std::time::Duration::from_millis(500) {
        return;
    }
    *over = Some((since, true));
    drop(over);
    log::info!("[shell] a tab rests over the taskbar: the main window comes up");
    crate::startup::show_main(app);
    // The dragged window stays above it.
    #[cfg(windows)]
    if let Some(w) = app.get_webview_window(dragged) {
        if let Ok(h) = w.hwnd() {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
            unsafe {
                let _ = SetWindowPos(HWND(h.0 as _), HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
    }
}

/// Shows a window and asks Windows to bring it to the front. Unlike
/// `set_focus` (tao), this never injects an Alt key press when Windows says
/// no: Windows then flashes the taskbar button, which is the polite answer.
/// Test copies never take the focus.
pub fn bring_to_front(win: &WebviewWindow) {
    if crate::startup::test_offscreen() {
        show_quietly(win);
        return;
    }
    // Never over a game in full screen: it would minimise, and a window
    // shown over it would cover it. Nothing happens; the log says why.
    // Only a click that asked for it (on the hub or the layer) lets it.
    if let Some(k) = crate::frames::front().and_then(|f| f.kind).filter(|_| !crate::snip::front_asked()) {
        log::info!("[focus] {} not brought to the front: a full-screen app is in front ({})", win.label(), k.name());
        return;
    }
    raise(win);
}

/// Brings `win` to the front because the user asked for it with a click (the
/// tray icon, its menu, a notification): even with a full-screen app in
/// front (`open_safe::open_asked`).
pub fn bring_to_front_asked(win: &WebviewWindow) {
    if crate::startup::test_offscreen() {
        show_quietly(win);
        return;
    }
    raise(win);
}

fn raise(win: &WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow;
        unsafe {
            let _ = SetForegroundWindow(HWND(h.0 as _));
        }
    }
    // The window in front is not enough: the keys go to the page only once
    // WebView2 has the keyboard focus (user 2026-12-07: a replay opened from
    // the capture hub over a game came up, and Space , . did nothing).
    let _ = win.as_ref().set_focus();
}

/// Shows a window without taking the focus.
fn show_quietly(win: &WebviewWindow) {
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
        unsafe {
            let _ = ShowWindow(HWND(hwnd.0 as _), SW_SHOWNOACTIVATE);
        }
        return;
    }
    let _ = win.show();
}

/// Applies the UI scale to one app window.
pub fn apply_scale(win: &WebviewWindow, scale: f64) {
    let _ = win.set_zoom(clamp_scale(scale));
}

pub fn apply_scale_all(app: &AppHandle, scale: f64) {
    for (l, w) in app.webview_windows() {
        if is_shell_label(&l) {
            apply_scale(&w, scale);
        }
    }
}

/// Makes the window for `label`. `at`: its top-left in physical pixels.
fn build(app: &AppHandle, label: &str, at: Option<(i32, i32)>, size: (f64, f64), maximized: bool, focus: bool) -> Result<WebviewWindow, String> {
    if let Some(w) = app.get_webview_window(label) {
        return Ok(w);
    }
    let test = crate::startup::test_offscreen();
    let (w, h) = (size.0.max(MIN_W), size.1.max(MIN_H));
    let win = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::default())
        .title("Lastshot")
        .inner_size(w, h)
        .min_inner_size(MIN_W, MIN_H)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .theme(Some(tauri::Theme::Dark))
        .background_color(tauri::window::Color(0x15, 0x16, 0x1b, 0xff))
        .drag_and_drop(false)
        // Test copies: no taskbar button (their windows are off screen).
        .skip_taskbar(test)
        .focused(focus && !test)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    if test {
        crate::recording::hide_from_alt_tab(&win);
    }
    let at = if test { Some(at.filter(|p| p.0 < -10000).unwrap_or((-26000, 120))) } else { at };
    match at {
        Some((x, y)) => {
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
        None => {
            let _ = win.center();
        }
    }
    crate::ext::allow_camera(&win);
    // File paths for drops on the page (the Editor's media bin and timeline), in any window that can show the Editor tab.
    crate::editor_media::install_drop_bridge(&win);
    apply_scale(&win, ui_scale(app));
    if maximized && !test {
        let _ = win.maximize();
    }
    if focus {
        bring_to_front(&win);
    } else {
        show_quietly(&win);
    }
    Ok(win)
}

/// Opens the windows of the saved layout that are not open yet (when the
/// main window shows; never in the tray-only start).
#[tauri::command]
pub async fn shell_restore(app: AppHandle) -> Result<ShellLayout, String> {
    let l = layout(&app);
    let screens = screens(&app);
    for w in l.windows.iter().filter(|w| w.label != MAIN) {
        if app.get_webview_window(&w.label).is_some() {
            continue;
        }
        let place = w.place.filter(|p| place_visible(p, &screens));
        let size = place.map(|p| (p.width, p.height)).unwrap_or((1100.0, 760.0));
        if let Err(e) = build(&app, &w.label, place.map(|p| (p.x, p.y)), size, place.is_some_and(|p| p.maximized), false) {
            log::warn!("[shell] could not reopen {}: {e}", w.label);
        }
    }
    Ok(l)
}

#[tauri::command]
pub fn shell_layout(app: AppHandle) -> ShellLayout {
    layout(&app)
}

#[tauri::command]
pub fn shell_set_active(app: AppHandle, window: tauri::Window, tab: String) -> Result<(), String> {
    let label = window.label().to_string();
    change(&app, false, |l| Ok(l.set_active(&label, &tab))).map(|_| ())
}

#[tauri::command]
pub fn shell_reorder(app: AppHandle, window: tauri::Window, tabs: Vec<String>) -> Result<(), String> {
    let label = window.label().to_string();
    change(&app, true, |l| Ok(l.reorder(&label, &tabs))).map(|_| ())
}

/// The calling window's tab strip (CSS px in its client area) and its tabs' (left, right).
#[tauri::command]
pub fn shell_report_strip(window: tauri::Window, rect: (f64, f64, f64, f64), tabs: Vec<(f64, f64)>) {
    STRIPS.lock().get_or_insert_with(HashMap::new).insert(window.label().to_string(), Strip { rect, tabs });
}

/// Test copies only: a pretend cursor (physical px) for tab-drag tests.
#[tauri::command]
pub fn shell_test_cursor(x: Option<i32>, y: Option<i32>) -> Result<(), String> {
    if !test_instance() {
        return Err("only in test copies".into());
    }
    *TEST_CURSOR.lock() = x.zip(y);
    Ok(())
}

/// A strip under the cursor: (window label, insert index), skipping `except`.
fn drop_target(app: &AppHandle, except: &str) -> Option<(String, usize)> {
    let (cx, cy) = cursor(app)?;
    let zoom = ui_scale(app);
    let strips = STRIPS.lock().clone().unwrap_or_default();
    let mut hits = vec![];
    for (label, s) in strips {
        if label == except || !is_shell_label(&label) {
            continue;
        }
        let Some(w) = app.get_webview_window(&label) else { continue };
        if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
            continue;
        }
        let (Ok(pos), Ok(sf)) = (w.inner_position(), w.scale_factor()) else { continue };
        let k = sf * zoom;
        let (l, t, r, b) = s.rect;
        // A little slack above and below the strip, like browsers.
        let slack = 12.0 * k;
        let (x0, y0) = (pos.x as f64 + l * k, pos.y as f64 + t * k - slack);
        let (x1, y1) = (pos.x as f64 + r * k, pos.y as f64 + b * k + slack);
        let (fx, fy) = (cx as f64, cy as f64);
        if fx >= x0 && fx < x1 && fy >= y0 && fy < y1 {
            let local = (fx - pos.x as f64) / k;
            hits.push((label, insert_index(&s.tabs, local), z_rank(&w)));
        }
    }
    hits.sort_by_key(|h| h.2);
    hits.into_iter().next().map(|(l, i, _)| (l, i))
}

/// Lower is nearer the top of the z-order.
fn z_rank(win: &WebviewWindow) -> u32 {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{GetWindow, GW_HWNDPREV};
        let mut n = 0u32;
        let mut cur = HWND(h.0 as _);
        unsafe {
            while let Ok(p) = GetWindow(cur, GW_HWNDPREV) {
                if p.is_invalid() || n > 5000 {
                    break;
                }
                cur = p;
                n += 1;
            }
        }
        return n;
    }
    let _ = win;
    0
}

fn hint(app: &AppHandle, target: Option<(String, usize)>) {
    let mut last = HINTED.lock();
    if let Some(old) = last.as_ref() {
        if target.as_ref().map(|t| &t.0) != Some(old) {
            let _ = app.emit_to(old.as_str(), EVT_HINT, None::<usize>);
        }
    }
    if let Some((l, i)) = &target {
        let _ = app.emit_to(l.as_str(), EVT_HINT, Some(*i));
    }
    *last = target.map(|t| t.0);
}

/// Where a window goes so the cursor sits at `grab` (CSS px) inside it.
fn place_under_cursor(app: &AppHandle, win: Option<&WebviewWindow>, grab: (f64, f64)) -> Option<(i32, i32)> {
    let (cx, cy) = cursor(app)?;
    let sf = win
        .and_then(|w| w.scale_factor().ok())
        .or_else(|| app.monitor_from_point(cx as f64, cy as f64).ok().flatten().map(|m| m.scale_factor()))
        .unwrap_or(1.0);
    let k = sf * ui_scale(app);
    // The client area starts at the outer corner (no frame on our windows).
    Some((cx - (grab.0 * k).round() as i32, cy - (grab.1 * k).round() as i32))
}

/// Tears `tab` out of the calling window into a new one under the cursor;
/// `grab` is where the cursor is inside the tab strip (CSS px), `size` the
/// new window's logical size. Returns the new window's label.
#[tauri::command]
pub async fn shell_tear_out(app: AppHandle, window: tauri::Window, tab: String, grab: (f64, f64), size: Option<(f64, f64)>) -> Result<String, String> {
    let from = window.label().to_string();
    // A window's only tab: the window itself is what moves (like browsers).
    if from != MAIN && layout(&app).win(&from).is_some_and(|w| w.tabs.len() == 1 && w.tabs[0] == tab) {
        return Ok(from);
    }
    let label = {
        let mut making = MAKING.lock();
        let l = layout(&app).new_label(&making);
        making.push(l.clone());
        l
    };
    let res = (|| {
        if layout(&app).host_of(&tab) != Some(from.as_str()) {
            return Err("That tab is not in this window.".to_string());
        }
        change(&app, true, |l| l.move_tab(&tab, &label, None).map(|_| true))?;
        Ok(())
    })();
    if let Err(e) = res {
        MAKING.lock().retain(|l| l != &label);
        return Err(e);
    }
    // The same size as the window it leaves, like browsers.
    let size = size.unwrap_or_else(|| {
        let sf = window.scale_factor().unwrap_or(1.0);
        window.inner_size().map(|s| (s.width as f64 / sf, s.height as f64 / sf)).unwrap_or((1100.0, 760.0))
    });
    let at = place_under_cursor(&app, None, grab);
    let built = build(&app, &label, at, size, false, false);
    MAKING.lock().retain(|l| l != &label);
    if let Err(e) = built {
        // Put the tab back.
        let _ = change(&app, true, |l| l.move_tab(&tab, &from, None).map(|_| true));
        return Err(e);
    }
    Ok(label)
}

/// Moves window `label` so the cursor sits at `grab` (CSS px) inside it, and
/// shows the drop hint on a strip under the cursor. Returns that target.
#[tauri::command]
pub fn shell_drag_to(app: AppHandle, label: String, grab: (f64, f64)) -> Option<(String, usize)> {
    if let Some(w) = app.get_webview_window(&label) {
        if w.is_maximized().unwrap_or(false) {
            let _ = w.unmaximize();
        }
        if let Some((x, y)) = place_under_cursor(&app, Some(&w), grab) {
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    taskbar_hover(&app, &label);
    let t = drop_target(&app, &label);
    hint(&app, t.clone());
    t
}

/// The drag ended. Over another window's strip, `tab` docks there (and the
/// dragged window closes once empty); else the dragged window stays and comes
/// to the front. Returns the window that holds the tab now.
#[tauri::command]
pub fn shell_drop(app: AppHandle, label: String, tab: String) -> Result<String, String> {
    let target = drop_target(&app, &label);
    hint(&app, None);
    *OVER_TASKBAR.lock() = None;
    let Some((to, index)) = target else {
        if let Some(w) = app.get_webview_window(&label) {
            // Dropped where its strip can't be reached (off a screen, under
            // the taskbar): it comes back on.
            keep_on_screen(&app, &w);
            bring_to_front(&w);
        }
        return Ok(label);
    };
    let before = layout(&app);
    change(&app, true, |l| l.move_tab(&tab, &to, Some(index)).map(|_| true))?;
    let after = layout(&app);
    // The dragged window is empty now: it goes without docking anything.
    if before.win(&label).is_some() && after.win(&label).is_none() {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.destroy();
        }
    }
    if let Some(w) = app.get_webview_window(&to) {
        bring_to_front(&w);
    }
    Ok(to)
}

/// Menus and keys: moves `tab` to window `to` ("new" makes one next to the
/// calling window) at `index`.
#[tauri::command]
pub async fn shell_move_tab(app: AppHandle, window: tauri::Window, tab: String, to: String, index: Option<usize>) -> Result<String, String> {
    let from = window.label().to_string();
    hint(&app, None);
    if to == "new" {
        let label = {
            let mut making = MAKING.lock();
            let l = layout(&app).new_label(&making);
            making.push(l.clone());
            l
        };
        let r = change(&app, true, |l| l.move_tab(&tab, &label, None).map(|_| true));
        if let Err(e) = r {
            MAKING.lock().retain(|l| l != &label);
            return Err(e);
        }
        // Next to the window it came from, cascaded.
        let (at, size) = match app.get_webview_window(&from) {
            Some(w) => {
                let p = w.outer_position().ok().map(|p| (p.x + 48, p.y + 48));
                let sf = w.scale_factor().unwrap_or(1.0);
                let s = w.inner_size().ok().map(|s| (s.width as f64 / sf, s.height as f64 / sf)).unwrap_or((1100.0, 760.0));
                (p, s)
            }
            None => (None, (1100.0, 760.0)),
        };
        let built = build(&app, &label, at, size, false, true);
        MAKING.lock().retain(|l| l != &label);
        if let Err(e) = built {
            let _ = change(&app, true, |l| l.move_tab(&tab, &from, None).map(|_| true));
            return Err(e);
        }
        return Ok(label);
    }
    let before = layout(&app);
    let src = before.host_of(&tab).map(str::to_string);
    change(&app, true, |l| l.move_tab(&tab, &to, index).map(|_| true))?;
    let after = layout(&app);
    if let Some(src) = src {
        if src != MAIN && before.win(&src).is_some() && after.win(&src).is_none() {
            if let Some(w) = app.get_webview_window(&src) {
                let _ = w.destroy();
            }
        }
    }
    if from != to {
        if let Some(w) = app.get_webview_window(&to) {
            bring_to_front(&w);
        } else if to == MAIN {
            // Docked into a main window that is not open (it was never made, or closed to the tray).
            crate::startup::show_main(&app);
        }
    }
    Ok(to)
}

/// Shows window `label` (made when it is gone: the main window from the
/// tray, a saved window from the layout), on a screen, in front.
async fn show_window(app: &AppHandle, label: &str) -> Result<(), String> {
    if label == MAIN {
        crate::startup::show_main(app);
        return Ok(());
    }
    match app.get_webview_window(label) {
        Some(w) => {
            // A window out of sight comes onto a screen first.
            if w.is_minimized().unwrap_or(false) {
                let _ = w.unminimize();
            }
            keep_on_screen(app, &w);
            bring_to_front(&w);
        }
        None => {
            shell_restore(app.clone()).await?;
        }
    }
    Ok(())
}

/// The one way to show a page (APP-MODEL 2.3): the address bar, Home, the
/// tray, toasts, the hub, the command line, drops and links all come here.
/// `from`: the tab it was opened from (its window and the opener rule).
/// A new window is made for [`Where::Window`]. Returns (tab id, window).
pub async fn open(app: &AppHandle, address: &str, at: Where, from: Option<&str>, after: Option<&str>) -> Result<(String, String), String> {
    open_dup(app, address, at, from, after, false).await
}

/// `open`; `dup`: see [`ShellLayout::open_dup`].
pub async fn open_dup(app: &AppHandle, address: &str, at: Where, from: Option<&str>, after: Option<&str>, dup: bool) -> Result<(String, String), String> {
    if !gate(app, address, at, from, after) {
        return Err(MODULE_OFF.into());
    }
    let l = layout(app);
    let new_window = at == Where::Window && (dup || l.showing(address).is_none());
    let label = if new_window {
        let mut making = MAKING.lock();
        let x = l.new_label(&making);
        making.push(x.clone());
        x
    } else {
        from.and_then(|f| l.host_of(f)).unwrap_or(MAIN).to_string()
    };
    let mut got = (String::new(), String::new());
    let r = change(app, true, |l| {
        got = l.open_dup(address, at, from, &label, after, dup)?;
        Ok(true)
    });
    if let Err(e) = r {
        MAKING.lock().retain(|x| x != &label);
        return Err(e);
    }
    let host = got.1.clone();
    if new_window && host == label {
        let (pos, size) = match from.and_then(|f| layout(app).host_of(f).map(str::to_string)).and_then(|h| app.get_webview_window(&h)) {
            Some(w) => (w.outer_position().ok().map(|p| (p.x + 48, p.y + 48)), (1100.0, 720.0)),
            None => (None, (1100.0, 720.0)),
        };
        let built = build(app, &label, pos, size, false, true);
        MAKING.lock().retain(|x| x != &label);
        if let Err(e) = built {
            let id = got.0.clone();
            let _ = change(app, true, |l| l.close_tab(&id).map(|_| true));
            return Err(e);
        }
    } else {
        MAKING.lock().retain(|x| x != &label);
        if at != Where::Background {
            show_window(app, &host).await?;
        }
    }
    Ok(got)
}

/// `open` for the windows: `from` is the calling window's tab.
#[tauri::command]
pub async fn shell_open(app: AppHandle, window: WebviewWindow, address: String, at: Option<Where>, from: Option<String>, after: Option<String>, dup: Option<bool>) -> Result<String, String> {
    // A page opened from the capture layer or hub (a clip, Clips, the
    // editor): the user's click asked for Lastshot, even over a game.
    if window.label() == crate::snip::SNIP_LABEL {
        crate::snip::ask_front(&format!("open {address} from the capture hub"));
    }
    open_dup(&app, &address, at.unwrap_or(Where::Tab), from.as_deref(), after.as_deref(), dup.unwrap_or(false)).await.map(|(id, _)| id)
}

/// "Reuse one viewer window": the file goes into the existing viewer window
/// of its own (one window, one tab, showing a file), which comes to the
/// front. False when there is none.
pub fn reuse_viewer(app: &AppHandle, address: &str, is_file: impl Fn(&str) -> bool) -> bool {
    let l = layout(app);
    let found = l
        .windows
        .iter()
        .filter(|w| w.label != MAIN && w.tabs.len() == 1)
        .find_map(|w| l.tabs.get(&w.tabs[0]).filter(|t| is_file(&t.address)).map(|_| (w.label.clone(), w.tabs[0].clone())));
    let Some((label, tab)) = found else { return false };
    if app.get_webview_window(&label).is_none() || change(app, true, |l| l.navigate(&tab, address, false)).is_err() {
        return false;
    }
    if let Some(w) = app.get_webview_window(&label) {
        bring_to_front(&w);
    }
    true
}

/// `open_soon` for a click in the tray menu (Settings, Shortcuts, About):
/// the user's own ask, so the window comes up now even with a full-screen
/// game in front, on a screen free of it when there is one.
pub fn open_soon_asked(app: &AppHandle, address: String) {
    crate::startup::show_main_asked(app);
    open_soon(app, address);
}

/// Opens `address` from the engine side (tray, command line, a file opened
/// with Lastshot): in a tab of the main window, which comes up.
pub fn open_soon(app: &AppHandle, address: String) {
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        let from = layout(&h).win(MAIN).map(|w| w.active.clone());
        if let Err(e) = open(&h, &address, Where::Tab, from.as_deref(), None).await {
            log::warn!("[shell] could not open {address}: {e}");
        }
    });
}

/// The page in `tab` moved on (a folder, a section, the next clip):
/// `replace` keeps the step count (like a redirect).
#[tauri::command]
pub fn shell_navigate(app: AppHandle, tab: String, address: String, replace: Option<bool>) -> Result<(), String> {
    if !gate(&app, &address, Where::Here, Some(&tab), None) {
        return Err(MODULE_OFF.into());
    }
    change(&app, true, |l| l.navigate(&tab, &address, replace.unwrap_or(false))).map(|_| ())
}

/// Back (-1) and forward (1) in `tab`, or several steps (its history menu).
#[tauri::command]
pub fn shell_go(app: AppHandle, tab: String, delta: i64) -> Result<bool, String> {
    let mut moved = false;
    change(&app, true, |l| {
        moved = l.go(&tab, delta)?;
        Ok(moved)
    })?;
    Ok(moved)
}

/// Shows `tab` wherever it is: the active tab of its window, which comes up.
#[tauri::command]
pub async fn shell_show_tab(app: AppHandle, tab: String) -> Result<(), String> {
    let host = layout(&app).host_of(&tab).map(str::to_string).ok_or_else(|| format!("Unknown tab: {tab}"))?;
    change(&app, true, |l| Ok(l.set_active(&host, &tab)))?;
    show_window(&app, &host).await
}

/// A copy of `tab` with its history, right after it.
#[tauri::command]
pub fn shell_duplicate(app: AppHandle, tab: String) -> Result<String, String> {
    let mut id = String::new();
    change(&app, true, |l| {
        id = l.duplicate(&tab)?;
        Ok(true)
    })?;
    Ok(id)
}

/// Recently closed tabs, newest last (for Ctrl+Shift+T).
static CLOSED: Mutex<Vec<ClosedTab>> = Mutex::new(Vec::new());

/// Closes a tab. The window closes when it was its last tab (the main
/// window's last tab turns into Home).
#[tauri::command]
pub fn shell_close_tab(app: AppHandle, tab: String) -> Result<ShellLayout, String> {
    let before = layout(&app);
    // The main window's last tab: like a browser, closing it closes the
    // window, the way its x does (to the tray, or quit: the close setting).
    // The tab turns into Home for the next open (Ctrl+Shift+T brings it back).
    let last_of_main = before.host_of(&tab).map(|h| h.to_string()) == Some(MAIN.to_string()) && before.win(MAIN).is_some_and(|w| w.tabs.len() <= 1);
    let close_main = |app: &AppHandle| {
        if let Some(w) = app.get_webview_window(MAIN) {
            log::info!("[shell] the last tab closed: the window closes");
            // Pages write what they hold first (an Editor project's last edits), then the window closes.
            // A second Ctrl+W inside the wait does not schedule a second close.
            static CLOSING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
            if CLOSING.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let _ = app.emit(crate::EVT_FLUSH_NOW, ());
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(crate::FLUSH_WAIT_MS));
                let _ = w.close();
                CLOSING.store(false, std::sync::atomic::Ordering::SeqCst);
            });
        }
    };
    let mut closed = None;
    let out = match change(&app, true, |l| {
        closed = Some(l.close_tab(&tab)?);
        Ok(true)
    }) {
        Ok(o) => o,
        Err(e) if last_of_main && e.contains("last tab") => {
            close_main(&app);
            return Ok(layout(&app));
        }
        Err(e) => return Err(e),
    };
    if last_of_main {
        close_main(&app);
    }
    if let Some(c) = closed {
        let src = c.window.clone();
        // A fresh Home (a new tab nobody used) is not worth reopening.
        let blank = c.tab.address == HOME && c.tab.history.len() <= 1;
        let mut list = CLOSED.lock();
        if !blank {
            list.push(c);
        }
        let n = list.len();
        if n > 25 {
            list.drain(..n - 25);
        }
        drop(list);
        if src != MAIN && before.win(&src).is_some() && out.win(&src).is_none() {
            if let Some(w) = app.get_webview_window(&src) {
                let _ = w.destroy();
            }
        }
    }
    Ok(out)
}

/// The addresses of the recently closed tabs, newest first ("Recently closed" in Search tabs).
#[tauri::command]
pub fn shell_closed_list() -> Vec<String> {
    CLOSED.lock().iter().rev().map(|c| c.tab.address.clone()).collect()
}

/// Reopens a closed tab (in its window when still open): the newest, or the one at `index` of
/// shell_closed_list. It leaves the list, so Ctrl+Shift+T never brings it back twice. Returns its id.
#[tauri::command]
pub async fn shell_reopen_closed(app: AppHandle, index: Option<usize>) -> Result<Option<String>, String> {
    let c = {
        let mut list = CLOSED.lock();
        let n = list.len();
        let i = index.unwrap_or(0);
        if i >= n {
            return Ok(None);
        }
        list.remove(n - 1 - i)
    };
    let mut got = (String::new(), MAIN.to_string());
    change(&app, true, |l| {
        got = l.reopen(&c);
        Ok(true)
    })?;
    show_window(&app, &got.1).await?;
    Ok(Some(got.0))
}

/// Pins or unpins a tab.
#[tauri::command]
pub fn shell_pin_tab(app: AppHandle, tab: String, on: bool) -> Result<(), String> {
    change(&app, true, |l| Ok(l.set_pinned(&tab, on))).map(|_| ())
}

/// Windows of a test copy that pretend to be full screen or on top (a test
/// window never covers the user's screen).
static TEST_STATE: Mutex<Vec<(String, &'static str)>> = Mutex::new(Vec::new());

fn test_flag(label: &str, what: &'static str, on: Option<bool>) -> bool {
    let mut v = TEST_STATE.lock();
    let has = v.iter().any(|(l, w)| l == label && *w == what);
    let want = on.unwrap_or(!has);
    v.retain(|(l, w)| !(l == label && *w == what));
    if want {
        v.push((label.to_string(), what));
    }
    want
}

/// Full screen for the calling window (a clip viewer's F). `on`: None toggles.
#[tauri::command]
pub fn shell_window_fullscreen(window: tauri::WebviewWindow, on: Option<bool>) -> bool {
    if crate::startup::test_offscreen() {
        return test_flag(window.label(), "fullscreen", on);
    }
    let now = window.is_fullscreen().unwrap_or(false);
    let want = on.unwrap_or(!now);
    if want != now {
        let _ = window.set_fullscreen(want);
    }
    want
}

/// Keeps the calling window above other apps. `on`: None toggles.
#[tauri::command]
pub fn shell_window_on_top(window: tauri::WebviewWindow, on: Option<bool>) -> bool {
    let want = test_flag(window.label(), "on-top", on);
    if !crate::startup::test_offscreen() {
        let _ = window.set_always_on_top(want);
    }
    want
}

/// Brings the calling window to the front (no injected keys).
#[tauri::command]
pub fn shell_focus_self(window: tauri::WebviewWindow) {
    bring_to_front(&window);
}

/// The calling window's UI scale was asked for (it applies the setting).
#[tauri::command]
pub fn shell_apply_scale(app: AppHandle, window: tauri::WebviewWindow) {
    apply_scale(&window, ui_scale(&app));
}

/// Window events for the app windows (from `on_window_event`).
pub fn on_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let label = window.label().to_string();
    if !is_shell_label(&label) {
        return;
    }
    match event {
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => remember_place(window),
        tauri::WindowEvent::CloseRequested { .. } if label != MAIN => {
            // A user close (button, Alt+F4): the tabs go home. A quit never
            // gets here, so the layout survives a restart.
            remember_place(window);
            let app = window.app_handle().clone();
            let _ = change(&app, true, |l| {
                l.dock_all(&label);
                Ok(true)
            });
        }
        tauri::WindowEvent::Destroyed => {
            if let Some(m) = STRIPS.lock().as_mut() {
                m.remove(&label);
            }
        }
        _ => {}
    }
}

fn remember_place(window: &tauri::Window) {
    if test_instance() || window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    // Ask the window before taking the settings lock: a window call can wait
    // for the main thread, so no lock is held across one.
    let got = (window.outer_position(), window.inner_size(), window.scale_factor());
    let Some(state) = window.app_handle().try_state::<AppState>() else { return };
    let mut s = state.settings.write();
    let Some(w) = s.shell.windows.iter_mut().find(|w| w.label == window.label()) else { return };
    if maximized {
        // Keep the normal place to come back to.
        let mut p = w.place.unwrap_or_default();
        p.maximized = true;
        w.place = Some(p);
        return;
    }
    let (Ok(pos), Ok(size), Ok(sf)) = got else { return };
    w.place = Some(Place {
        x: pos.x,
        y: pos.y,
        width: (size.width as f64 / sf).round(),
        height: (size.height as f64 / sf).round(),
        maximized: false,
    });
}

/// The main window is about to close for real (to the tray): its place and
/// the layout are written now, so it reopens where it was.
pub fn before_close(window: &tauri::Window) {
    remember_place(window);
    save_now(window.app_handle());
}

/// Where the main window was last, if it is on some screen.
pub fn main_place(app: &AppHandle) -> Option<Place> {
    if test_instance() {
        return None;
    }
    let p = layout(app).win(MAIN)?.place?;
    place_visible(&p, &screens(app)).then_some(p)
}

#[cfg(test)]
mod place_tests {
    use super::{fit_logical, on_screen_place};

    #[test]
    fn a_small_laptop_screen_gets_a_window_that_fits() {
        // 1366x768 at 150%, taskbar taking 48 px: 910x480 logical.
        let (size, min) = fit_logical(1366.0, 720.0, 1.5, (1280.0, 820.0), (1040.0, 680.0));
        assert!(size.0 <= 910.0 && size.1 <= 480.0, "{size:?}");
        assert!(min.0 <= size.0 && min.1 <= size.1);
        // A big screen keeps the configured size.
        assert_eq!(fit_logical(2560.0, 1400.0, 1.0, (1280.0, 820.0), (1040.0, 680.0)), ((1280.0, 820.0), (1040.0, 680.0)));
    }

    const ONE: [(i32, i32, i32, i32); 1] = [(0, 0, 1920, 1040)];

    #[test]
    fn a_window_whose_strip_shows_stays() {
        assert_eq!(on_screen_place((100, 100, 1100, 760), &ONE, 40), None);
        // Mostly off to the right, but 300 px of its strip still shows.
        assert_eq!(on_screen_place((1620, 200, 1100, 760), &ONE, 40), None);
    }

    #[test]
    fn a_window_off_every_screen_comes_back_whole() {
        assert_eq!(on_screen_place((2500, 300, 1100, 760), &ONE, 40), Some((820, 280)));
        assert_eq!(on_screen_place((-1300, 100, 1100, 760), &ONE, 40), Some((0, 100)));
    }

    #[test]
    fn a_strip_above_the_screen_or_under_the_taskbar_comes_back() {
        assert_eq!(on_screen_place((300, -200, 1100, 760), &ONE, 40), Some((300, 0)));
        assert_eq!(on_screen_place((300, 1030, 1100, 760), &ONE, 40), Some((300, 280)));
    }

    #[test]
    fn the_nearest_screen_takes_it() {
        let two = [(0, 0, 1920, 1040), (1920, 0, 2560, 1400)];
        assert_eq!(on_screen_place((5000, 100, 1100, 760), &two, 40), Some((3380, 100)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A layout from old-style ids (they convert to tabs with addresses).
    fn l(wins: &[(&str, &[&str], &str)]) -> ShellLayout {
        ShellLayout {
            windows: wins
                .iter()
                .map(|(label, tabs, active)| ShellWin { label: label.to_string(), tabs: tabs.iter().map(|t| t.to_string()).collect(), active: active.to_string(), place: None })
                .collect(),
            ..Default::default()
        }
        .normalized()
    }
    fn tabs(l: &ShellLayout, label: &str) -> Vec<String> {
        l.win(label).map(|w| w.tabs.clone()).unwrap_or_default()
    }
    fn addr(l: &ShellLayout, tab: &str) -> String {
        l.tabs[tab].address.clone()
    }
    fn active(l: &ShellLayout, label: &str) -> String {
        l.win(label).unwrap().active.clone()
    }

    #[test]
    fn a_new_install_opens_on_home_and_main_is_never_empty() {
        let x = ShellLayout::first_run();
        assert_eq!(x.windows.len(), 1);
        let t = tabs(&x, MAIN);
        assert_eq!(t.len(), 1);
        assert_eq!(addr(&x, &t[0]), HOME);
        let empty = ShellLayout { windows: vec![ShellWin { label: MAIN.into(), ..Default::default() }], ..Default::default() }.normalized();
        assert_eq!(addr(&empty, &tabs(&empty, MAIN)[0]), HOME);
    }

    #[test]
    fn old_layouts_convert_to_pages() {
        let mut old = ShellLayout::default();
        old.windows = vec![
            ShellWin { label: MAIN.into(), tabs: vec!["home".into(), "clips".into(), "viewer-2".into(), "newtab-1".into(), "bogus".into()], active: "viewer-2".into(), place: None },
            ShellWin { label: "shell-2".into(), tabs: vec!["settings".into(), "clips".into()], active: "settings".into(), place: None },
        ];
        old.docs.insert("viewer-2".into(), TabDoc { kind: "viewer".into(), path: "C:\\a.mp4".into(), title: "a".into() });
        old.docs.insert("newtab-1".into(), TabDoc { kind: "newtab".into(), ..Default::default() });
        old.hidden = vec!["studio".into()];
        let n = old.normalized();
        assert_eq!(tabs(&n, MAIN), vec!["home", "clips", "viewer-2", "newtab-1"]);
        assert_eq!(addr(&n, "clips"), "lastshot://clips");
        assert_eq!(addr(&n, "viewer-2"), "C:\\a.mp4");
        assert_eq!(addr(&n, "newtab-1"), HOME);
        assert_eq!(active(&n, MAIN), "viewer-2");
        // "clips" was in main already: shell-2 keeps settings only.
        assert_eq!(tabs(&n, "shell-2"), vec!["settings"]);
        // Old fields are never written back.
        let json = serde_json::to_string(&n).unwrap();
        assert!(!json.contains("hidden") && !json.contains("docs"));
        let back: ShellLayout = serde_json::from_str(&json).unwrap();
        assert_eq!(back.normalized(), n);
        let v: ShellLayout = serde_json::from_str(r#"{"windows":[{"label":"main","tabs":["audio"]}]}"#).unwrap();
        let v = v.normalized();
        assert_eq!(addr(&v, "audio"), "lastshot://audio");
    }

    #[test]
    fn history_is_per_tab_like_a_browser() {
        let mut t = Tab::at(HOME);
        assert!(t.visit("lastshot://clips", false));
        assert!(t.visit("D:\\Clips", false));
        assert!(!t.visit("D:\\Clips", false), "same place: no step");
        assert!(t.go(-1));
        assert_eq!(t.address, "lastshot://clips");
        assert!(t.go(-1));
        assert!(!t.go(-1), "nothing before Home");
        assert!(t.go(2));
        assert_eq!(t.address, "D:\\Clips");
        assert!(!t.go(1));
        t.go(-2);
        t.visit("lastshot://settings", false);
        assert_eq!(t.history, vec![HOME.to_string(), "lastshot://settings".into()], "a new place drops the steps ahead");
        t.visit("lastshot://settings/sound", true);
        assert_eq!(t.history.len(), 2, "replace keeps the count");
        assert_eq!(t.address, "lastshot://settings/sound");
        for i in 0..80 {
            t.visit(&format!("D:\\{i}"), false);
        }
        assert_eq!(t.history.len(), HISTORY_MAX);
        assert_eq!(t.history[t.at], t.address);
        // A saved tab whose history lost its place is fixed.
        let broken = Tab { address: "X:\\y".into(), history: vec!["A".into()], at: 5 }.fixed();
        assert_eq!((broken.history.len(), broken.at), (1, 0));
        assert_eq!(broken.history[0], "X:\\y");
    }

    #[test]
    fn open_follows_the_instance_rules() {
        let mut x = ShellLayout::first_run();
        let home = tabs(&x, MAIN)[0].clone();
        // From Home, "here": Home becomes Settings (Back returns to Home).
        let (s, w) = x.open("lastshot://settings", Where::Here, Some(&home), MAIN, None).unwrap();
        assert_eq!((s.as_str(), w.as_str()), (home.as_str(), MAIN));
        assert_eq!(x.tabs[&s].history.len(), 2);
        // Settings exists once: opening another section goes to that tab.
        let (n, _) = x.open(HOME, Where::Tab, Some(&s), MAIN, None).unwrap();
        assert_ne!(n, s);
        assert_eq!(active(&x, MAIN), n);
        let (s2, _) = x.open("lastshot://settings/sound#mic", Where::Tab, Some(&n), MAIN, None).unwrap();
        assert_eq!(s2, s);
        assert_eq!(addr(&x, &s), "lastshot://settings/sound#mic");
        assert_eq!(active(&x, MAIN), s);
        // A file is shown by one tab; Home opens as often as asked.
        let (v, _) = x.open("C:\\Clips\\a.mp4", Where::Tab, Some(&n), MAIN, None).unwrap();
        let (v2, _) = x.open("c:/clips/A.mp4", Where::Tab, Some(&n), MAIN, None).unwrap();
        assert_eq!(v, v2);
        let (h2, _) = x.open(HOME, Where::Tab, Some(&n), MAIN, None).unwrap();
        assert!(h2 != n);
        // A project is the Editor.
        let (e, _) = x.open("lastshot://editor", Where::Tab, None, MAIN, None).unwrap();
        let (e2, _) = x.open("D:\\x.lsproj", Where::Tab, None, MAIN, None).unwrap();
        assert_eq!(e, e2);
        assert_eq!(addr(&x, &e), "D:\\x.lsproj");
        assert!(x.open("  ", Where::Tab, None, MAIN, None).is_err());
    }

    #[test]
    fn new_tabs_go_after_their_opener_and_background_stays_behind() {
        let mut x = ShellLayout::first_run();
        let home = tabs(&x, MAIN)[0].clone();
        let (c, _) = x.open("lastshot://clips", Where::Tab, Some(&home), MAIN, None).unwrap();
        let (a, _) = x.open("C:\\a.mp4", Where::Background, Some(&c), MAIN, None).unwrap();
        // Chrome's opener rule: the next one goes after the last one opened.
        let (b, _) = x.open("C:\\b.mp4", Where::Background, Some(&c), MAIN, Some(&a)).unwrap();
        assert_eq!(tabs(&x, MAIN), vec![home.clone(), c.clone(), a, b]);
        assert_eq!(active(&x, MAIN), c, "background tabs open behind");
        // A window of its own.
        let (w, label) = x.open("C:\\c.mp4", Where::Window, Some(&c), "shell-2", None).unwrap();
        assert_eq!(label, "shell-2");
        assert_eq!(tabs(&x, "shell-2"), vec![w]);
    }

    #[test]
    fn closing_reopening_and_the_last_tab() {
        let mut x = ShellLayout::first_run();
        let home = tabs(&x, MAIN)[0].clone();
        let (c, _) = x.open("D:\\Clips", Where::Tab, Some(&home), MAIN, None).unwrap();
        x.navigate(&c, "D:\\Clips\\cs2", false).unwrap();
        let closed = x.close_tab(&c).unwrap();
        assert!(!x.knows(&c));
        assert_eq!(active(&x, MAIN), home);
        let (r, _) = x.reopen(&closed);
        assert_eq!(addr(&x, &r), "D:\\Clips\\cs2");
        assert!(x.go(&r, -1).unwrap(), "history came back too");
        // The main window's last tab turns into Home; a fresh Home stays.
        let mut y = ShellLayout::first_run();
        let only = tabs(&y, MAIN)[0].clone();
        assert!(y.close_tab(&only).is_err());
        y.navigate(&only, "lastshot://studio", false).unwrap();
        let c2 = y.close_tab(&only).unwrap();
        assert_eq!(addr(&y, &only), HOME);
        let (back, _) = y.reopen(&c2);
        assert_eq!(back, only);
        assert_eq!(addr(&y, &only), "lastshot://studio");
        assert_eq!(tabs(&y, MAIN).len(), 1);
        // A torn-out window's last tab closes the window.
        let mut z = ShellLayout::first_run();
        let (t, _) = z.open("C:\\a.mp4", Where::Window, None, "shell-2", None).unwrap();
        z.close_tab(&t).unwrap();
        assert!(z.normalized().win("shell-2").is_none());
    }

    #[test]
    fn duplicate_copies_history_but_not_single_pages() {
        let mut x = ShellLayout::first_run();
        let home = tabs(&x, MAIN)[0].clone();
        x.navigate(&home, "D:\\Clips", false).unwrap();
        let d = x.duplicate(&home).unwrap();
        assert_eq!(x.tabs[&d], x.tabs[&home]);
        assert_eq!(tabs(&x, MAIN), vec![home.clone(), d]);
        let (s, _) = x.open("lastshot://settings", Where::Tab, Some(&home), MAIN, None).unwrap();
        assert!(x.duplicate(&s).is_err());
    }

    #[test]
    fn heavy_modules_load_on_demand() {
        assert_eq!(heavy_module("lastshot://editor"), Some("editor"));
        assert_eq!(heavy_module("D:\\x.lsproj"), Some("editor"));
        assert_eq!(heavy_module("lastshot://studio/layers"), Some("studio"));
        assert_eq!(heavy_module("lastshot://clips"), None);
        assert_eq!(heavy_module("lastshot://audio"), None);
        let mut x = l(&[("main", &["home"], "home")]);
        let (e, _) = x.open("lastshot://editor", Where::Tab, None, MAIN, None).unwrap();
        let (s, _) = x.open("lastshot://studio", Where::Tab, None, MAIN, None).unwrap();
        x.open("lastshot://settings", Where::Tab, None, MAIN, None).unwrap();
        assert_eq!(x.heavy_present(), vec!["editor", "studio"]);
        // A restart closes the heavy modules that do not start with Lastshot.
        let y = x.without_heavy_off(&["studio".to_string()]);
        assert!(!y.tabs.contains_key(&e) && y.tabs.contains_key(&s));
        assert_eq!(y.heavy_present(), vec!["studio"]);
        let z = x.without_heavy_off(&[]);
        assert!(z.heavy_present().is_empty() && z.tabs.values().any(|t| t.address == "lastshot://settings"));
        assert!(z.windows[0].tabs.iter().all(|t| z.tabs.contains_key(t)));
    }

    #[test]
    fn instance_keys() {
        assert_eq!(instance_key(HOME), None);
        assert_eq!(instance_key("lastshot://settings/sound#mic").as_deref(), Some("settings"));
        assert_eq!(instance_key("C:/Clips/").as_deref(), Some("c:\\clips"));
        assert_eq!(instance_key("D:\\x.LSPROJ").as_deref(), Some("editor"));
        assert_eq!(instance_key("lastshot://clips/recent").as_deref(), Some("lastshot://clips/recent"));
        assert_eq!(instance_key("lastshot://clips/find/17"), None);
        let mut l = ShellLayout::default();
        l.windows.push(ShellWin { label: "main".into(), tabs: vec!["t1".into(), "t2".into()], active: "t1".into(), ..Default::default() });
        l.tabs.insert("t1".into(), Tab::at(HOME));
        l.tabs.insert("t2".into(), Tab::at("lastshot://clips/starred"));
        assert_eq!(l.showing("lastshot://clips").as_deref(), Some("t2"));
        assert_eq!(l.open("lastshot://clips", Where::Tab, None, "main", None).map(|r| r.0).as_deref(), Ok("t2"));
        assert_eq!(l.tabs["t2"].address, "lastshot://clips/starred");
        // "All clips" takes the Clips tab to the library.
        assert_eq!(l.open("lastshot://clips/all", Where::Tab, None, "main", None).map(|r| r.0).as_deref(), Ok("t2"));
        assert_eq!(l.tabs["t2"].address, "lastshot://clips/all");
    }

    #[test]
    fn new_tab_gestures_background_and_again() {
        let mut l = ShellLayout::default();
        l.windows.push(ShellWin { label: "main".into(), tabs: vec!["t1".into(), "t2".into()], active: "t1".into(), ..Default::default() });
        l.tabs.insert("t1".into(), Tab::at(HOME));
        l.tabs.insert("t2".into(), Tab::at("C:\\Clips"));
        // A background open of what is already open stays where it is (no switch).
        let r = l.open("C:\\Clips", Where::Background, Some("t1"), "main", None).unwrap();
        assert_eq!(r.0, "t2");
        assert_eq!(l.win("main").unwrap().active, "t1");
        // "Open it again": another tab right after the opener, not shown yet.
        let r = l.open_dup("C:\\Clips", Where::Background, Some("t1"), "main", None, true).unwrap();
        assert_ne!(r.0, "t2");
        assert_eq!(l.win("main").unwrap().tabs[1], r.0);
        assert_eq!(l.win("main").unwrap().active, "t1");
        // The Editor exists once, whatever the gesture.
        let a = l.open_dup("lastshot://editor", Where::Tab, Some("t1"), "main", None, true).unwrap().0;
        let b = l.open_dup("lastshot://editor", Where::Tab, Some("t1"), "main", None, true).unwrap().0;
        assert_eq!(a, b);
    }

    #[test]
    fn labels() {
        assert!(is_shell_label("main"));
        assert!(is_shell_label("shell-2"));
        assert!(!is_shell_label("shell-"));
        assert!(!is_shell_label("shell-x"));
        assert!(!is_shell_label("frame-2"));
    }

    #[test]
    fn tearing_out_docking_moving_and_pinning() {
        let mut x = l(&[("main", &["home", "clips", "editor", "studio", "audio", "settings"], "home")]);
        x.move_tab("audio", "shell-2", None).unwrap();
        x.move_tab("editor", "shell-2", Some(0)).unwrap();
        assert_eq!(tabs(&x, "shell-2"), vec!["editor", "audio"]);
        assert_eq!(active(&x, "shell-2"), "editor");
        assert_eq!(x.new_label(&[]), "shell-3");
        assert_eq!(x.new_label(&["shell-3".into()]), "shell-4");
        // Docking the last tab back closes the window.
        x.move_tab("editor", MAIN, Some(1)).unwrap();
        x.move_tab("audio", MAIN, None).unwrap();
        assert!(x.win("shell-2").is_none());
        assert_eq!(tabs(&x, MAIN)[1], "editor");
        // Moving within a window.
        x.move_tab("home", MAIN, Some(3)).unwrap();
        assert_eq!(tabs(&x, MAIN)[..3], ["editor", "clips", "home"].map(String::from));
        assert!(!x.reorder(MAIN, &["settings".to_string()]));
        // A window that closes docks its tabs.
        x.move_tab("studio", "shell-2", None).unwrap();
        x.dock_all("shell-2");
        assert_eq!(tabs(&x, MAIN).last().unwrap(), "studio");
        x.dock_all(MAIN); // never
        // The main window keeps one tab.
        let mut y = l(&[("main", &["home"], "home"), ("shell-2", &["clips"], "clips")]);
        assert!(y.move_tab("home", "shell-2", None).is_err());
        assert!(y.move_tab("bogus", "shell-2", None).is_err());
        // Pinned first.
        assert!(x.set_pinned("settings", true));
        assert!(!x.set_pinned("settings", true));
        assert_eq!(tabs(&x.normalized(), MAIN)[0], "settings");
        x.close_tab("settings").unwrap();
        assert!(x.normalized().pinned.is_empty());
    }

    #[test]
    fn insert_points_and_places() {
        let t = [(0.0, 100.0), (100.0, 180.0), (180.0, 300.0)];
        assert_eq!(insert_index(&t, 10.0), 0);
        assert_eq!(insert_index(&t, 60.0), 1);
        assert_eq!(insert_index(&t, 150.0), 2);
        assert_eq!(insert_index(&t, 999.0), 3);
        let screens = [(0, 0, 1920, 1080), (1920, -300, 3840, 2160)];
        let p = |x, y| Place { x, y, width: 900.0, height: 600.0, maximized: false };
        assert!(place_visible(&p(100, 100), &screens));
        assert!(place_visible(&p(4000, -200), &screens)); // the 4K screen above
        assert!(!place_visible(&p(-3000, 100), &screens)); // an unplugged monitor
        assert!(!place_visible(&Place { width: 50.0, ..p(100, 100) }, &screens));
        assert_eq!(clamp_scale(3.0), 2.0);
        assert_eq!(clamp_scale(0.1), 0.5);
        assert_eq!(clamp_scale(f64::NAN), 1.0);
        assert_eq!(clamp_scale(1.104), 1.1);
        let w: ShellWin = serde_json::from_str(r#"{"label":"shell-2","place":{"x":-1,"y":2,"width":800,"height":600}}"#).unwrap();
        assert!(!w.place.unwrap().maximized);
    }
}
