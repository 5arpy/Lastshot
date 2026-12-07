//! Windows side of `audio_self`: the session watcher, the chime player, the
//! report and the route reset.

use std::collections::HashMap;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::core::{implement, Interface, GUID, HRESULT, HSTRING, PCWSTR};
use windows::Win32::Foundation::BOOL;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED, STGM};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

use super::*;

const CTX: GUID = GUID::from_u128(CONTEXT_GUID);
const GROUP: GUID = GUID::from_u128(GROUP_GUID);
const PKEY_FRIENDLY: PROPERTYKEY = PROPERTYKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 14 };

enum Msg {
    Rescan,
    Devices,
    Apply,
    Windows { volume: f32, mute: bool },
    Renamed,
    Stop(Sender<()>),
}

static TX: Mutex<Option<Sender<Msg>>> = Mutex::new(None);

fn send(m: Msg) -> bool {
    TX.lock().ok().and_then(|t| t.as_ref().map(|t| t.send(m).is_ok())).unwrap_or(false)
}

fn com() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

fn enumerator() -> Option<IMMDeviceEnumerator> {
    com();
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() }
}

unsafe fn pwstr(p: windows::core::Result<windows::core::PWSTR>) -> String {
    match p {
        Ok(p) if !p.is_null() => {
            let s = p.to_string().unwrap_or_default();
            CoTaskMemFree(Some(p.0 as *const std::ffi::c_void));
            s
        }
        _ => String::new(),
    }
}

unsafe fn dev_id(d: &IMMDevice) -> String {
    pwstr(d.GetId())
}

unsafe fn dev_name(d: &IMMDevice) -> String {
    d.OpenPropertyStore(STGM(0)).ok().and_then(|s| s.GetValue(&PKEY_FRIENDLY).ok()).map(|v| v.to_string()).unwrap_or_default()
}

fn icon_path() -> String {
    std::env::current_exe().map(|p| format!("{},0", p.display())).unwrap_or_default()
}

// ------------------------------------------------------------- notifications

#[implement(IMMNotificationClient)]
struct Devices;

impl IMMNotificationClient_Impl for Devices_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> windows::core::Result<()> {
        send(Msg::Devices);
        Ok(())
    }
    fn OnDeviceAdded(&self, _: &PCWSTR) -> windows::core::Result<()> {
        send(Msg::Devices);
        Ok(())
    }
    fn OnDeviceRemoved(&self, _: &PCWSTR) -> windows::core::Result<()> {
        send(Msg::Devices);
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> windows::core::Result<()> {
        Ok(())
    }
}

#[implement(IAudioSessionNotification)]
struct NewSession;

impl IAudioSessionNotification_Impl for NewSession_Impl {
    fn OnSessionCreated(&self, _: Option<&IAudioSessionControl>) -> windows::core::Result<()> {
        // Heavy work never runs on Windows' callback thread.
        send(Msg::Rescan);
        Ok(())
    }
}

#[implement(IAudioSessionEvents)]
struct Events;

fn theirs(ctx: *const GUID) -> bool {
    ctx.is_null() || unsafe { *ctx } != CTX
}

impl IAudioSessionEvents_Impl for Events_Impl {
    fn OnDisplayNameChanged(&self, name: &PCWSTR, ctx: *const GUID) -> windows::core::Result<()> {
        if theirs(ctx) && unsafe { name.to_string().unwrap_or_default() } != DISPLAY_NAME {
            send(Msg::Renamed);
        }
        Ok(())
    }
    fn OnIconPathChanged(&self, _: &PCWSTR, ctx: *const GUID) -> windows::core::Result<()> {
        if theirs(ctx) {
            send(Msg::Renamed);
        }
        Ok(())
    }
    fn OnSimpleVolumeChanged(&self, volume: f32, mute: BOOL, ctx: *const GUID) -> windows::core::Result<()> {
        if theirs(ctx) {
            send(Msg::Windows { volume, mute: mute.as_bool() });
        }
        Ok(())
    }
    fn OnChannelVolumeChanged(&self, _: u32, _: *const f32, _: u32, _: *const GUID) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnGroupingParamChanged(&self, _: *const GUID, ctx: *const GUID) -> windows::core::Result<()> {
        if theirs(ctx) {
            send(Msg::Renamed);
        }
        Ok(())
    }
    fn OnStateChanged(&self, _: AudioSessionState) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnSessionDisconnected(&self, _: AudioSessionDisconnectReason) -> windows::core::Result<()> {
        send(Msg::Rescan);
        Ok(())
    }
}

// ------------------------------------------------------------- the watcher

struct Tracked {
    ctl: IAudioSessionControl2,
    events: IAudioSessionEvents,
    /// Volume and mute the session had before Lastshot set its own (Windows
    /// remembers one per exe: put back at quit).
    before: Option<(f32, bool)>,
    renames: u32,
}

struct Watcher {
    en: IMMDeviceEnumerator,
    devices: IMMNotificationClient,
    notify: IAudioSessionNotification,
    managers: Vec<IAudioSessionManager2>,
    tracked: HashMap<String, Tracked>,
}

pub fn start(app: tauri::AppHandle) {
    let (tx, rx) = channel();
    if let Ok(mut t) = TX.lock() {
        *t = Some(tx);
    }
    let _ = std::thread::Builder::new().name("lastshot-own-sound".into()).spawn(move || run(app, rx));
}

pub fn apply_now() {
    send(Msg::Apply);
}

pub fn stop(wait: Duration) {
    let (tx, rx) = channel();
    if send(Msg::Stop(tx)) {
        let _ = rx.recv_timeout(wait);
    }
}

fn run(app: tauri::AppHandle, rx: Receiver<Msg>) {
    let Some(en) = enumerator() else {
        log::warn!("[lastshot::audio_self] Windows audio is not available");
        return;
    };
    let devices: IMMNotificationClient = Devices.into();
    let _ = unsafe { en.RegisterEndpointNotificationCallback(&devices) };
    let mut w = Watcher { en, devices, notify: NewSession.into(), managers: Vec::new(), tracked: HashMap::new() };
    w.rewatch();
    w.sweep();
    let mut save_at: Option<Instant> = None;
    let mut sweep_at: Option<Instant> = None;
    loop {
        let wait = [save_at, sweep_at].iter().flatten().map(|t| t.saturating_duration_since(Instant::now())).min().unwrap_or(Duration::from_secs(30));
        match rx.recv_timeout(wait) {
            Ok(Msg::Rescan) | Ok(Msg::Renamed) => {
                sweep_at.get_or_insert(Instant::now() + Duration::from_millis(120));
            }
            Ok(Msg::Devices) => {
                w.rewatch();
                sweep_at.get_or_insert(Instant::now() + Duration::from_millis(300));
            }
            Ok(Msg::Apply) => w.apply_volume(true),
            Ok(Msg::Windows { volume, mute }) => {
                let mut s = sound();
                let v = LastshotSound::clean_volume(volume).unwrap_or(s.volume);
                if (s.volume - v).abs() > 0.002 || s.mute != mute {
                    s.volume = v;
                    s.mute = mute;
                    set_sound(s.clone());
                    // The other Lastshot sessions follow (Settings' mixer does not group).
                    w.apply_volume(false);
                    super::announce(&app, &s);
                    save_at = Some(Instant::now() + Duration::from_millis(700));
                }
            }
            Ok(Msg::Stop(done)) => {
                w.restore();
                if save_at.is_some() {
                    let _ = super::persist(&app, &sound());
                }
                let _ = done.send(());
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        let now = Instant::now();
        if save_at.is_some_and(|t| t <= now) {
            save_at = None;
            if let Err(e) = super::persist(&app, &sound()) {
                log::warn!("[lastshot::audio_self] could not save Lastshot's volume: {e}");
            }
        }
        if sweep_at.is_none_or(|t| t <= now) {
            sweep_at = None;
            w.sweep();
        }
    }
}

impl Watcher {
    fn rewatch(&mut self) {
        unsafe {
            for m in self.managers.drain(..) {
                let _ = m.UnregisterSessionNotification(&self.notify);
            }
            let Ok(col) = self.en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return };
            for i in 0..col.GetCount().unwrap_or(0) {
                let Ok(dev) = col.Item(i) else { continue };
                let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                // Windows only reports new sessions after the list was read once.
                let _ = mgr.GetSessionEnumerator();
                if mgr.RegisterSessionNotification(&self.notify).is_ok() {
                    self.managers.push(mgr);
                }
            }
        }
    }

    /// Names, icons and groups every Lastshot session; new ones get
    /// Lastshot's volume and are watched.
    fn sweep(&mut self) {
        let own = own_pids_fresh();
        let me = std::process::id();
        let icon = icon_path();
        let s = sound();
        let mut seen = std::collections::HashSet::new();
        for mgr in &self.managers {
            unsafe {
                let Ok(list) = mgr.GetSessionEnumerator() else { continue };
                for j in 0..list.GetCount().unwrap_or(0) {
                    let Ok(c) = list.GetSession(j) else { continue };
                    let Ok(c2) = c.cast::<IAudioSessionControl2>() else { continue };
                    let Ok(pid) = c2.GetProcessId() else { continue };
                    if pid == 0 || !own.contains(&pid) || c2.IsSystemSoundsSession() == HRESULT(0) {
                        continue;
                    }
                    let state = c2.GetState().unwrap_or(AudioSessionStateExpired);
                    let key = pwstr(c2.GetSessionInstanceIdentifier());
                    if state == AudioSessionStateExpired || key.is_empty() {
                        continue;
                    }
                    seen.insert(key.clone());
                    let tracked = self.tracked.get_mut(&key);
                    if tracked.as_ref().is_some_and(|t| t.renames >= 6) {
                        continue; // something keeps renaming it back: stop the tug of war
                    }
                    name_session(&c2, &icon);
                    if pid == me {
                        // lastshot.exe's own (hidden) streams: named in case
                        // Windows shows them anyway, never held (they must expire).
                        continue;
                    }
                    if let Some(t) = tracked {
                        t.renames += 1;
                        continue;
                    }
                    let events: IAudioSessionEvents = Events.into();
                    let _ = c2.RegisterAudioSessionNotification(&events);
                    let before = c2.cast::<ISimpleAudioVolume>().ok().and_then(|v| Some((v.GetMasterVolume().ok()?, v.GetMute().ok()?.as_bool())));
                    let mut t = Tracked { ctl: c2, events, before, renames: 0 };
                    set_volume(&t.ctl, &s);
                    if before.is_some_and(|(v, m)| (v - s.volume).abs() <= 0.002 && m == s.mute) {
                        t.before = None; // nothing changed: nothing to put back
                    }
                    self.tracked.insert(key, t);
                }
            }
        }
        // Sessions gone or expired: let go (they may expire now).
        let gone: Vec<String> = self.tracked.keys().filter(|k| !seen.contains(*k)).cloned().collect();
        for k in gone {
            if let Some(t) = self.tracked.remove(&k) {
                unsafe {
                    let _ = t.ctl.UnregisterAudioSessionNotification(&t.events);
                }
            }
        }
    }

    fn apply_volume(&mut self, all: bool) {
        let s = sound();
        for t in self.tracked.values() {
            unsafe { set_volume(&t.ctl, &s) };
        }
        let _ = all;
    }

    /// Puts the runtime's remembered volume back as it was (quit).
    fn restore(&mut self) {
        for (_, t) in self.tracked.drain() {
            unsafe {
                if let (Some((v, m)), Ok(sv)) = (t.before, t.ctl.cast::<ISimpleAudioVolume>()) {
                    let _ = sv.SetMasterVolume(v, &CTX);
                    let _ = sv.SetMute(BOOL::from(m), &CTX);
                }
                let _ = t.ctl.UnregisterAudioSessionNotification(&t.events);
            }
        }
        unsafe {
            for m in self.managers.drain(..) {
                let _ = m.UnregisterSessionNotification(&self.notify);
            }
            let _ = self.en.UnregisterEndpointNotificationCallback(&self.devices);
        }
    }
}

unsafe fn name_session(c: &IAudioSessionControl2, icon: &str) {
    if pwstr(c.GetDisplayName()) != DISPLAY_NAME {
        let _ = c.SetDisplayName(&HSTRING::from(DISPLAY_NAME), &CTX);
    }
    if !icon.is_empty() && !pwstr(c.GetIconPath()).eq_ignore_ascii_case(icon) {
        let _ = c.SetIconPath(&HSTRING::from(icon), &CTX);
    }
    if c.GetGroupingParam().ok() != Some(GROUP) {
        let _ = c.SetGroupingParam(&GROUP, &CTX);
    }
}

unsafe fn set_volume(c: &IAudioSessionControl2, s: &LastshotSound) {
    let Ok(v) = c.cast::<ISimpleAudioVolume>() else { return };
    if v.GetMasterVolume().map(|x| (x - s.volume).abs() > 0.002).unwrap_or(true) {
        let _ = v.SetMasterVolume(s.volume, &CTX);
    }
    if v.GetMute().map(|m| m.as_bool() != s.mute).unwrap_or(true) {
        let _ = v.SetMute(BOOL::from(s.mute), &CTX);
    }
}

// ------------------------------------------------------------- chimes

static CHIME_TX: Mutex<Option<Sender<&'static [u8]>>> = Mutex::new(None);

pub fn chime(wav: &'static [u8]) {
    let mut g = match CHIME_TX.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if g.as_ref().is_some_and(|t| t.send(wav).is_ok()) {
        return;
    }
    let (tx, rx) = channel::<&'static [u8]>();
    let _ = tx.send(wav);
    *g = Some(tx);
    let _ = std::thread::Builder::new().name("lastshot-chime".into()).spawn(move || chime_thread(rx));
}

struct Player {
    device: String,
    client: IAudioClient,
    render: IAudioRenderClient,
    pcm_rate: u32,
    channels: u16,
}

/// One render stream, kept (stopped) a while after a chime, so the hidden
/// session is not made again for each chime.
fn chime_thread(rx: Receiver<&'static [u8]>) {
    com();
    let mut player: Option<Player> = None;
    loop {
        let wav = match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(w) => w,
            Err(RecvTimeoutError::Timeout) => {
                player = None; // idle: release the stream; its session expires
                continue;
            }
            Err(_) => return,
        };
        let Some(pcm) = parse_wav(wav) else { continue };
        let s = sound();
        let gain = s.gain();
        if gain <= 0.0 {
            continue;
        }
        let samples = apply_gain(&pcm.samples, gain);
        let Some(en) = enumerator() else { continue };
        let dev = unsafe { pick_device(&en, &s.output) };
        let Some(dev) = dev else { continue };
        let id = unsafe { dev_id(&dev) };
        if player.as_ref().is_none_or(|p| p.device != id || p.pcm_rate != pcm.rate || p.channels != pcm.channels) {
            drop(player.take());
            player = unsafe { open_player(&dev, id, &pcm) };
        }
        let Some(p) = player.as_ref() else { continue };
        if unsafe { play(p, &samples) }.is_err() {
            player = None;
        }
    }
}

/// Lastshot's output if it is plugged in, else Windows' default.
unsafe fn pick_device(en: &IMMDeviceEnumerator, output: &str) -> Option<IMMDevice> {
    if !output.is_empty() {
        if let Ok(d) = en.GetDevice(&HSTRING::from(output)) {
            if d.GetState().map(|s| s == DEVICE_STATE_ACTIVE).unwrap_or(false) {
                return Some(d);
            }
        }
    }
    en.GetDefaultAudioEndpoint(eRender, eConsole).ok()
}

unsafe fn open_player(dev: &IMMDevice, device: String, pcm: &Pcm) -> Option<Player> {
    let client: IAudioClient = dev.Activate(CLSCTX_ALL, None).ok()?;
    let block = pcm.channels * 2;
    let wf = WAVEFORMATEX {
        wFormatTag: 1,
        nChannels: pcm.channels,
        nSamplesPerSec: pcm.rate,
        nAvgBytesPerSec: pcm.rate * block as u32,
        nBlockAlign: block,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    let guid = GUID::from_u128(CHIME_SESSION_GUID);
    let flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    match client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags | HIDDEN_SESSION_FLAGS, 1_000_000, 0, &wf, Some(&guid)) {
        Ok(()) => note_stream(OwnStream::Chime, true, ""),
        Err(e) => {
            // Never a visible chime row: no hidden session, no chime.
            note_stream(OwnStream::Chime, false, &format!("did not open: {e}"));
            return None;
        }
    }
    let render: IAudioRenderClient = client.GetService().ok()?;
    Some(Player { device, client, render, pcm_rate: pcm.rate, channels: pcm.channels })
}

unsafe fn play(p: &Player, samples: &[i16]) -> windows::core::Result<()> {
    let ch = p.channels as usize;
    let total = samples.len() / ch;
    let size = p.client.GetBufferSize()? as usize;
    let mut done = 0usize;
    let mut started = false;
    let deadline = Instant::now() + Duration::from_millis((total as u64 * 1000 / p.pcm_rate.max(1) as u64) + 1500);
    while done < total && Instant::now() < deadline {
        let free = size.saturating_sub(p.client.GetCurrentPadding()? as usize);
        let n = free.min(total - done);
        if n > 0 {
            let buf = p.render.GetBuffer(n as u32)? as *mut i16;
            std::ptr::copy_nonoverlapping(samples[done * ch..].as_ptr(), buf, n * ch);
            p.render.ReleaseBuffer(n as u32, 0)?;
            done += n;
        }
        if !started {
            p.client.Start()?;
            started = true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    while started && p.client.GetCurrentPadding()? > 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let _ = p.client.Stop();
    let _ = p.client.Reset();
    Ok(())
}

// ------------------------------------------------------------- report and routes

pub fn report() -> SelfReport {
    let own = own_pids_fresh();
    let me = std::process::id();
    let names: HashMap<u32, String> = crate::audio_routing::app_output::raw_processes().into_iter().map(|p| (p.pid, p.exe)).collect();
    let notes = super::stream_notes();
    let own_hidden = !notes.is_empty() && notes.iter().all(|n| n.hidden);
    let icon = icon_path();
    let mut sessions = Vec::new();
    if let Some(en) = enumerator() {
        unsafe {
            if let Ok(col) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                for i in 0..col.GetCount().unwrap_or(0) {
                    let Ok(dev) = col.Item(i) else { continue };
                    let (eid, ename) = (dev_id(&dev), dev_name(&dev));
                    let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                    let Ok(list) = mgr.GetSessionEnumerator() else { continue };
                    for j in 0..list.GetCount().unwrap_or(0) {
                        let Ok(c) = list.GetSession(j) else { continue };
                        let Ok(c2) = c.cast::<IAudioSessionControl2>() else { continue };
                        let Ok(pid) = c2.GetProcessId() else { continue };
                        if !own.contains(&pid) {
                            continue;
                        }
                        let st = c2.GetState().unwrap_or(AudioSessionStateExpired);
                        let (volume, mute) = c2.cast::<ISimpleAudioVolume>().ok().and_then(|v| Some((v.GetMasterVolume().ok()?, v.GetMute().ok()?.as_bool()))).unwrap_or((1.0, false));
                        let display_name = pwstr(c2.GetDisplayName());
                        let icon_path = pwstr(c2.GetIconPath());
                        let grouped = c2.GetGroupingParam().ok() == Some(GROUP);
                        sessions.push(SessionInfo {
                            pid,
                            exe: names.get(&pid).cloned().unwrap_or_default(),
                            lastshot_process: pid == me,
                            endpoint: ename.clone(),
                            endpoint_id: eid.clone(),
                            named: display_name == DISPLAY_NAME && icon_path.eq_ignore_ascii_case(&icon) && grouped,
                            display_name,
                            icon_path,
                            grouped,
                            hidden: (pid == me).then_some(own_hidden),
                            state: match st {
                                s if s == AudioSessionStateActive => "active",
                                s if s == AudioSessionStateInactive => "inactive",
                                _ => "expired",
                            }
                            .into(),
                            volume,
                            mute,
                        });
                    }
                }
            }
        }
    }
    let watching = TX.lock().map(|t| t.is_some()).unwrap_or(false);
    SelfReport { watching, own_pids: own.iter().copied().collect(), sessions, routes: routes(&own, &names), ..Default::default() }
}

fn device_names() -> HashMap<String, String> {
    crate::audio_routing::app_output::list_render_devices().into_iter().map(|d| (d.id, d.name)).collect()
}

/// Windows' remembered route per exe path among Lastshot's processes
/// (lastshot.exe and the runtime its windows run on).
fn routes(own: &std::collections::HashSet<u32>, names: &HashMap<u32, String>) -> Vec<RouteInfo> {
    use crate::audio_guard::win::identity;
    use crate::audio_routing::app_output::get_app_device;
    let me = std::process::id();
    let mut by_path: std::collections::BTreeMap<String, RouteInfo> = Default::default();
    for &pid in own {
        let exe = names.get(&pid).cloned().unwrap_or_default();
        if pid != me && !crate::audio_routing::owner::is_runtime_host(&exe) {
            continue; // crash handlers and the like play nothing
        }
        let (path, _) = identity(pid);
        let key = if path.is_empty() { exe.to_lowercase() } else { path.to_lowercase() };
        let r = by_path.entry(key).or_insert_with(|| RouteInfo {
            exe: exe.clone(),
            exe_path: path.clone(),
            kind: if pid == me { "lastshot" } else { "windowRuntime" }.into(),
            ..Default::default()
        });
        r.pids.push(pid);
    }
    let devs = device_names();
    // Other apps on the same runtime path share its route.
    let raw = crate::audio_routing::app_output::raw_processes();
    let owners = crate::audio_routing::owner::resolve(&raw);
    for r in by_path.values_mut() {
        r.pids.sort_unstable();
        let pid = r.pids[0];
        match get_app_device(pid, true) {
            Ok(o) => r.output = o,
            Err(e) => r.error = e,
        }
        if let Ok(m) = get_app_device(pid, false) {
            r.mic = m;
        }
        r.output_name = r.output.as_ref().map(|o| devs.get(o).cloned().unwrap_or_else(|| "an output that is not plugged in".into())).unwrap_or_default();
        r.mic_name = if r.mic.is_some() { "a remembered microphone".into() } else { String::new() };
        if r.kind == "windowRuntime" {
            let mut others: Vec<String> = raw
                .iter()
                .filter(|p| !own.contains(&p.pid) && p.exe.eq_ignore_ascii_case(&r.exe))
                .filter(|p| identity(p.pid).0.eq_ignore_ascii_case(&r.exe_path))
                .filter_map(|p| owners.get(&p.pid))
                .filter(|n| !crate::audio_routing::owner::is_shared_host(n))
                .map(|n| crate::audio_routing::owner::display_name(n).to_string())
                .collect();
            others.sort_by_key(|n| n.to_lowercase());
            others.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
            r.shared_with = others;
        }
    }
    by_path.into_values().collect()
}

pub fn reset_routes() -> ResetResult {
    use crate::audio_routing::app_output::set_app_device;
    let own = own_pids_fresh();
    let names: HashMap<u32, String> = crate::audio_routing::app_output::raw_processes().into_iter().map(|p| (p.pid, p.exe)).collect();
    let mut out = ResetResult::default();
    for r in routes(&own, &names) {
        let label = if r.kind == "lastshot" { "Lastshot".to_string() } else { "Lastshot's windows".to_string() };
        for (render, set) in [(true, r.output.is_some()), (false, r.mic.is_some())] {
            if !set {
                continue;
            }
            let what = format!("{label}: {}", if render { "output" } else { "microphone" });
            match set_app_device(r.pids[0], render, None) {
                Ok(()) => out.cleared.push(what),
                Err(e) => out.failed.push(format!("{what} ({e})")),
            }
        }
    }
    out
}
