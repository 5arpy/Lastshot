//! What "PC sound" records: every output, chosen outputs, chosen apps, or
//! every app except some, with Windows' process loopback (Windows 10 build
//! 20348+ / 11). Process loopback is not tied to an output: one stream per
//! app hears that app on whichever outputs it plays (Microsoft's
//! ApplicationLoopback sample: "the capture is not tied to a specific audio
//! endpoint"). The plan below decides which streams to keep open.

use serde::{Deserialize, Serialize};

/// Whose sound "PC sound" means.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AppAudio {
    /// Everything every app plays, on every output (default), so a game on
    /// VB3 is recorded while the Windows default is VB1. Left out: Lastshot
    /// itself (the viewer's own sound) and a sound router's copy (Voicemeeter,
    /// an audio repeater), so nothing is recorded twice.
    #[default]
    All,
    /// Only what plays on the Windows default output (the old "Everything").
    DefaultOutput,
    /// What plays on these outputs (one or several), each app once.
    Outputs { ids: Vec<String> },
    /// Only these apps (one or several) and the processes they started.
    Apps { exes: Vec<String> },
    /// Everything except these apps (e.g. a voice chat, music).
    AllExcept { exes: Vec<String> },
    /// Old profiles: only this app (read as `Apps`).
    Only { exe: String },
    /// Old profiles: everything except this app (read as `AllExcept`).
    Except { exe: String },
}

/// Apps that replay other apps' sound on a second output (a mixer or
/// repeater). Recording every app would hear their copy as well as the
/// original, so "every output" leaves the router's tree out instead.
pub const ROUTERS: &[&str] = &[
    "voicemeeter.exe",
    "voicemeeterpro.exe",
    "voicemeeter8.exe",
    "voicemeeter8x64.exe",
    "voicemeeterpro_x64.exe",
    "voicemeeter_x64.exe",
    "audiorepeater.exe",
    "audiorepeater_ks.exe",
    "steelseriessonar.exe",
];

/// Process loopback failed once (older Windows): "every output" records the
/// default output for the rest of the run instead of retrying each second.
pub static BROKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The tree "every output" leaves out: the first running router, else
/// `own` (Lastshot). `running` lists (pid, exe) of top-most processes.
pub fn left_out(running: &[(u32, String)], own: u32) -> (u32, Option<String>) {
    for r in ROUTERS {
        if let Some((pid, exe)) = running.iter().find(|(_, e)| e.eq_ignore_ascii_case(r)) {
            return (*pid, Some(exe.clone()));
        }
    }
    (own, None)
}

pub fn is_router(exe: &str) -> bool {
    ROUTERS.iter().any(|r| r.eq_ignore_ascii_case(exe))
}

/// An output a router reads from (its sound reaches the speakers again
/// through the router). Windows does not say which outputs a router reads, so
/// this goes by the names the virtual-cable drivers give their devices (a
/// heuristic: "VB1 (VB-Audio Voicemeeter VAIO)", "CABLE Input (VB-Audio
/// Virtual Cable)", "SteelSeries Sonar - Gaming").
pub fn is_router_input(device_name: &str) -> bool {
    let n = device_name.to_ascii_lowercase();
    ["vb-audio", "voicemeeter", "virtual cable", "sonar"].iter().any(|k| n.contains(k))
}

// ---------------------------------------------------------------------------
// What to open for "PC sound": the plan (pure; the audio thread's planner
// feeds it the processes, the sound sessions and the outputs every second).
// ---------------------------------------------------------------------------

/// A running process (exe in lower case).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub exe: String,
}

/// A sound session that plays (or can play) on an output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sess {
    pub pid: u32,
    pub device_id: String,
}

/// One stream the audio thread keeps open for PC sound.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Lane {
    /// Everything every app plays, except this process tree (one stream).
    Exclude { pid: u32 },
    /// Only this process tree, wherever it plays (one stream per app).
    Include { pid: u32, exe: String },
    /// Everything that plays on this output (endpoint loopback).
    Endpoint { id: String },
}

/// What PC sound opens right now, and what the user should know about it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Plan {
    pub lanes: Vec<Lane>,
    /// A router whose copy is left out (no double sound): its exe.
    pub router_left_out: Option<String>,
    /// Apps whose own sound could not be split from something left out
    /// (process loopback takes whole trees): their exes.
    pub not_split: Vec<String>,
    /// Endpoint mode only: the same sound reaches two recorded outputs
    /// (a router plays one recorded output's sound on another): (from, to).
    pub double: Option<(String, String)>,
    /// Per-app sound is not available (older Windows or refused): the plan
    /// fell back to outputs.
    pub fell_back: bool,
    /// Chosen outputs that are not connected now (their ids).
    pub missing_outputs: Vec<String>,
    /// Chosen apps that are not running now (their exes as chosen).
    pub waiting_apps: Vec<String>,
    /// Separate tracks: one stream per app beside a mixed stream (every app,
    /// an output), so each app's sound also has its own track. Never in the mix.
    pub side: Vec<Lane>,
}

/// What the planner knows this second.
pub struct World<'a> {
    pub procs: &'a [Proc],
    /// Render sessions only (pid 0 / system sounds already left out).
    pub sessions: &'a [Sess],
    /// Active outputs: (id, name).
    pub outputs: &'a [(String, String)],
    pub default_output: Option<&'a str>,
    pub own_pid: u32,
    /// Lastshot's own sound (viewer, previews) is wanted in clips.
    pub own_sound: bool,
    /// Windows' process loopback works on this PC.
    pub per_app: bool,
    /// Separate tracks are wanted: mixed streams get per-app side streams.
    pub split: bool,
}

impl AppAudio {
    /// Old one-app choices as the lists they are now.
    pub fn normalized(&self) -> AppAudio {
        match self {
            AppAudio::Only { exe } => AppAudio::Apps { exes: vec![exe.clone()] },
            AppAudio::Except { exe } => AppAudio::AllExcept { exes: vec![exe.clone()] },
            AppAudio::Outputs { ids } if ids.is_empty() => AppAudio::All,
            AppAudio::AllExcept { exes } if exes.is_empty() => AppAudio::All,
            other => other.clone(),
        }
    }
}

fn same_exe(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Parent of `pid`, by the snapshot (None at the top or for an unknown pid).
fn parent_of(procs: &[Proc], pid: u32) -> Option<u32> {
    procs.iter().find(|p| p.pid == pid).map(|p| p.ppid).filter(|pp| *pp != 0 && *pp != pid)
}

/// `pid` and its ancestors, nearest first (cycles from reused pids stop it).
fn chain(procs: &[Proc], pid: u32) -> Vec<u32> {
    let mut out = vec![pid];
    let mut cur = pid;
    while let Some(p) = parent_of(procs, cur) {
        if out.contains(&p) || out.len() > 64 {
            break;
        }
        out.push(p);
        cur = p;
    }
    out
}

/// True when `pid` is `root` or started (directly or not) by it.
fn in_tree(procs: &[Proc], pid: u32, root: u32) -> bool {
    chain(procs, pid).contains(&root)
}

/// Top-most processes running `exe` (whose parent is not the same app).
pub fn tops_of(procs: &[Proc], exe: &str) -> Vec<u32> {
    let matching: Vec<&Proc> = procs.iter().filter(|p| same_exe(&p.exe, exe)).collect();
    matching
        .iter()
        .filter(|p| !matching.iter().any(|q| q.pid == p.ppid && q.pid != p.pid))
        .map(|p| p.pid)
        .collect()
}

fn exe_of(procs: &[Proc], pid: u32) -> String {
    procs.iter().find(|p| p.pid == pid).map(|p| p.exe.clone()).unwrap_or_default()
}

/// The include streams for these candidate processes: each candidate's own
/// tree, unless something left out runs inside that tree (process loopback
/// takes whole trees, so Steam's tree would bring an excluded game along;
/// that app is reported as not split instead), and never a tree that an
/// already chosen ancestor covers.
fn include_set(procs: &[Proc], candidates: &[u32], left_roots: &[u32], not_split: &mut Vec<String>) -> Vec<Lane> {
    let excluded = |pid: u32| left_roots.iter().any(|r| in_tree(procs, pid, *r));
    let mut chosen: Vec<u32> = Vec::new();
    for &c in candidates {
        if chosen.contains(&c) || excluded(c) {
            continue;
        }
        // Something left out runs inside c's tree: c cannot be taken whole.
        if left_roots.iter().any(|r| *r != c && in_tree(procs, *r, c)) {
            let e = exe_of(procs, c);
            if !e.is_empty() && !not_split.contains(&e) {
                not_split.push(e);
            }
            continue;
        }
        chosen.push(c);
    }
    let kept: Vec<u32> = chosen
        .iter()
        .copied()
        .filter(|c| !chain(procs, *c).iter().skip(1).any(|a| chosen.contains(a)))
        .collect();
    kept.into_iter().map(|pid| Lane::Include { pid, exe: exe_of(procs, pid) }).collect()
}

/// The streams PC sound needs for `mode` in this world.
pub fn plan(mode: &AppAudio, w: &World) -> Plan {
    let mode = mode.normalized();
    let mut p = Plan::default();
    let is_on = |id: &str| w.outputs.iter().any(|(o, _)| o == id);
    let name_of = |id: &str| w.outputs.iter().find(|(o, _)| o == id).map(|(_, n)| n.clone()).unwrap_or_default();
    let default_lane = || w.default_output.map(|d| Lane::Endpoint { id: d.to_string() });

    // Routers running (top-most processes only).
    let routers: Vec<(u32, String)> = ROUTERS.iter().flat_map(|r| tops_of(w.procs, r).into_iter().map(move |pid| (pid, r.to_string()))).collect();
    let own_roots: Vec<u32> = if w.own_sound { vec![] } else { vec![w.own_pid] };
    // Session pids in a stable order (first seen first), each once.
    let mut session_pids: Vec<u32> = Vec::new();
    for s in w.sessions {
        if !session_pids.contains(&s.pid) {
            session_pids.push(s.pid);
        }
    }

    match &mode {
        AppAudio::DefaultOutput => {
            p.lanes.extend(default_lane());
            if w.split && w.per_app {
                if let Some(d) = w.default_output {
                    let left: Vec<u32> = own_roots.iter().copied().chain(routers.iter().map(|r| r.0)).collect();
                    // What a router plays on the default output came from
                    // the apps on its inputs: those apps are heard too.
                    let router_here = w.sessions.iter().any(|s| s.device_id == d && routers.iter().any(|(r, _)| in_tree(w.procs, s.pid, *r)));
                    let cands: Vec<u32> = session_pids
                        .iter()
                        .copied()
                        .filter(|pid| w.sessions.iter().any(|s| s.pid == *pid && (s.device_id == d || router_here && is_router_input(&name_of(&s.device_id)))))
                        .collect();
                    p.side = include_set(w.procs, &cands, &left, &mut Vec::new());
                }
            }
        }
        AppAudio::Outputs { ids } => {
            p.missing_outputs = ids.iter().filter(|id| !is_on(id)).cloned().collect();
            let chosen: Vec<&String> = ids.iter().filter(|id| is_on(id)).collect();
            if !w.per_app {
                p.fell_back = true;
                p.lanes = chosen.iter().map(|id| Lane::Endpoint { id: (*id).clone() }).collect();
                // A router playing on one recorded output while another
                // recorded output feeds it: the same sound twice.
                let feeds = chosen.iter().find(|id| is_router_input(&name_of(id)));
                let router_out = chosen.iter().find(|id| {
                    w.sessions.iter().any(|s| s.device_id.as_str() == id.as_str() && routers.iter().any(|(r, _)| in_tree(w.procs, s.pid, *r)))
                });
                if let (Some(a), Some(b)) = (feeds, router_out) {
                    if a != b {
                        p.double = Some((name_of(a), name_of(b)));
                    }
                }
                return p;
            }
            // Each app whose sound is on a chosen output, once (one stream
            // per app hears it on every output). A router's copy counts only
            // when none of the outputs it reads is chosen: then it is the
            // only copy of that sound.
            let reads_chosen = chosen.iter().any(|id| is_router_input(&name_of(id)));
            let mut left = own_roots.clone();
            for (r, exe) in &routers {
                let plays_on_chosen = w.sessions.iter().any(|s| in_tree(w.procs, s.pid, *r) && chosen.iter().any(|c| **c == s.device_id));
                if reads_chosen && plays_on_chosen {
                    left.push(*r);
                    p.router_left_out.get_or_insert_with(|| exe.clone());
                }
            }
            let cands: Vec<u32> = session_pids
                .iter()
                .copied()
                .filter(|pid| w.sessions.iter().any(|s| s.pid == *pid && chosen.iter().any(|c| **c == s.device_id)))
                .collect();
            p.lanes = include_set(w.procs, &cands, &left, &mut p.not_split);
        }
        AppAudio::Apps { exes } => {
            if !w.per_app {
                p.fell_back = true;
                p.lanes.extend(default_lane());
                return p;
            }
            let mut cands = Vec::new();
            for e in exes {
                let tops = tops_of(w.procs, e);
                if tops.is_empty() {
                    p.waiting_apps.push(e.clone());
                }
                cands.extend(tops);
            }
            p.lanes = include_set(w.procs, &cands, &[], &mut p.not_split);
        }
        AppAudio::All | AppAudio::AllExcept { .. } => {
            if !w.per_app {
                p.fell_back = true;
                p.lanes.extend(default_lane());
                return p;
            }
            let except: Vec<String> = match &mode {
                AppAudio::AllExcept { exes } => exes.clone(),
                _ => vec![],
            };
            let mut left: Vec<u32> = own_roots.clone();
            for (r, exe) in &routers {
                left.push(*r);
                p.router_left_out.get_or_insert_with(|| exe.clone());
            }
            for e in &except {
                left.extend(tops_of(w.procs, e));
            }
            left.dedup();
            match left.as_slice() {
                // One tree to leave out: one stream that also catches apps
                // the moment they start.
                [one] => {
                    p.lanes.push(Lane::Exclude { pid: *one });
                    if w.split {
                        p.side = include_set(w.procs, &session_pids, &left, &mut Vec::new());
                    }
                }
                // None (own sound wanted, no router) or several: each app
                // that has sound, one stream each.
                _ => p.lanes = include_set(w.procs, &session_pids, &left, &mut p.not_split),
            }
        }
        AppAudio::Only { .. } | AppAudio::Except { .. } => unreachable!("normalized"),
    }
    p
}

#[cfg(windows)]
pub use imp::*;

#[cfg(windows)]
mod imp {
    use std::sync::mpsc;
    use windows::core::{implement, Interface, IUnknown, HRESULT, PCWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::*;
    use windows::core::PROPVARIANT;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    /// Every running process (pid, parent, exe in lower case): one snapshot.
    pub fn snapshot() -> Vec<super::Proc> {
        let mut all = Vec::new();
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return all };
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut ok = Process32FirstW(snap, &mut e).is_ok();
            while ok {
                let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let exe = String::from_utf16_lossy(&e.szExeFile[..n]).to_ascii_lowercase();
                all.push(super::Proc { pid: e.th32ProcessID, ppid: e.th32ParentProcessID, exe });
                ok = Process32NextW(snap, &mut e).is_ok();
            }
            let _ = CloseHandle(snap);
        }
        all
    }

    /// Process ids running `exe` (file name, any case), top-most first.
    pub fn pids_of(exe: &str) -> Vec<u32> {
        super::tops_of(&snapshot(), exe)
    }

    #[implement(IActivateAudioInterfaceCompletionHandler, windows::Win32::System::Com::IAgileObject)]
    struct Done(mpsc::SyncSender<()>);

    // Agile: Windows may call back on any thread.
    impl windows::Win32::System::Com::IAgileObject_Impl for Done_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for Done_Impl {
        fn ActivateCompleted(&self, _op: Option<&IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
            let _ = self.0.send(());
            Ok(())
        }
    }

    /// An audio client capturing one process tree (or all but it), already
    /// initialised for 48 kHz stereo float and started.
    pub unsafe fn open(pid: u32, include: bool) -> windows::core::Result<(IAudioClient, IAudioCaptureClient)> {
        // A hidden session of its own (no ghost "Lastshot" in the mixers);
        // should Windows refuse the flags, a plain one rather than no sound.
        match open_with(pid, include, true) {
            Ok(r) => {
                crate::audio_self::note_stream(crate::audio_self::OwnStream::AppSound, true, "");
                Ok(r)
            }
            Err(e) => {
                crate::audio_self::note_stream(crate::audio_self::OwnStream::AppSound, false, &e.to_string());
                open_with(pid, include, false)
            }
        }
    }

    unsafe fn open_with(pid: u32, include: bool, hidden: bool) -> windows::core::Result<(IAudioClient, IAudioCaptureClient)> {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: if include {
                        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                    } else {
                        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                    },
                },
            },
        };
        // PROPVARIANT { vt = VT_BLOB, blob = params }.
        // ManuallyDrop: the wrapper would PropVariantClear (free) our blob,
        // which lives on this stack frame.
        let mut pv: std::mem::ManuallyDrop<PROPVARIANT> = std::mem::ManuallyDrop::new(std::mem::zeroed());
        let raw = &mut *pv as *mut PROPVARIANT as *mut u8;
        *(raw as *mut u16) = 65; // VT_BLOB
        *(raw.add(8) as *mut u32) = std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32;
        *(raw.add(16) as *mut *mut u8) = &mut params as *mut _ as *mut u8;

        let (tx, rx) = mpsc::sync_channel(1);
        let handler: IActivateAudioInterfaceCompletionHandler = Done(tx).into();
        let path: Vec<u16> = "VAD\\Process_Loopback\0".encode_utf16().collect();
        let op = ActivateAudioInterfaceAsync(PCWSTR(path.as_ptr()), &IAudioClient::IID, Some(&*pv as *const PROPVARIANT), &handler)?;
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| windows::core::Error::from(HRESULT(0x8000_000Au32 as i32)))?; // E_PENDING-ish timeout
        let mut hr = HRESULT(0);
        let mut unk: Option<IUnknown> = None;
        op.GetActivateResult(&mut hr, &mut unk)?;
        hr.ok()?;
        let client: IAudioClient = unk.ok_or_else(|| windows::core::Error::from(HRESULT(0x8000_4003u32 as i32)))?.cast()?;

        // Process loopback has no mix format: ask for 48 kHz stereo float.
        let wf = WAVEFORMATEX {
            wFormatTag: 3, // WAVE_FORMAT_IEEE_FLOAT
            nChannels: 2,
            nSamplesPerSec: 48_000,
            nAvgBytesPerSec: 48_000 * 8,
            nBlockAlign: 8,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        let guid = windows::core::GUID::from_u128(crate::audio_self::fresh_session_guid());
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
        let (flags, session) = if hidden { (flags | crate::audio_self::HIDDEN_SESSION_FLAGS, Some(&guid as *const _)) } else { (flags, None) };
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 20_0000, 0, &wf, session)?;
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        Ok((client, capture))
    }
}

#[cfg(test)]
mod tests {
    use super::AppAudio;

    #[test]
    fn app_audio_json_shape() {
        let v: AppAudio = serde_json::from_str(r#"{"kind":"except","exe":"Discord.exe"}"#).unwrap();
        assert_eq!(v, AppAudio::Except { exe: "Discord.exe".into() });
        assert_eq!(serde_json::to_string(&AppAudio::All).unwrap(), r#"{"kind":"all"}"#);
        assert_eq!(serde_json::to_string(&AppAudio::DefaultOutput).unwrap(), r#"{"kind":"defaultOutput"}"#);
    }

    #[test]
    fn every_output_leaves_out_a_router_else_lastshot() {
        use super::left_out;
        assert_eq!(left_out(&[], 42), (42, None));
        let vm = vec![(7, "voicemeeter8x64.exe".to_string())];
        assert_eq!(left_out(&vm, 42), (7, Some("voicemeeter8x64.exe".into())));
        let other = vec![(9, "discord.exe".to_string())];
        assert_eq!(left_out(&other, 42), (42, None));
    }

    use super::{plan, Lane, Proc, Sess, World};

    fn p(pid: u32, ppid: u32, exe: &str) -> Proc {
        Proc { pid, ppid, exe: exe.into() }
    }
    fn s(pid: u32, dev: &str) -> Sess {
        Sess { pid, device_id: dev.into() }
    }
    fn outs() -> Vec<(String, String)> {
        vec![
            ("vb1".into(), "VB1 (VB-Audio Voicemeeter VAIO)".into()),
            ("vb3".into(), "VB3 (VB-Audio Voicemeeter VAIO)".into()),
            ("hp".into(), "Headphones (Arctis Nova 7)".into()),
        ]
    }
    /// The user's PC: explorer starts Lastshot (with its WebView2), Discord,
    /// Riot's launcher (which starts Valorant), Voicemeeter and Spotify.
    fn procs() -> Vec<Proc> {
        vec![
            p(1, 0, "explorer.exe"),
            p(10, 1, "lastshot.exe"),
            p(11, 10, "msedgewebview2.exe"),
            p(20, 1, "discord.exe"),
            p(21, 20, "discord.exe"),
            p(30, 1, "riotclientservices.exe"),
            p(31, 30, "valorant.exe"),
            p(32, 31, "valorant-win64-shipping.exe"),
            p(40, 1, "voicemeeter8x64.exe"),
            p(50, 1, "spotify.exe"),
        ]
    }
    /// Valorant on VB3 (the default), Discord's voice on VB1 by its own
    /// Output Device, Spotify on VB1, Voicemeeter plays both on the headphones,
    /// Lastshot's viewer on the headphones.
    fn sessions() -> Vec<Sess> {
        vec![s(32, "vb3"), s(21, "vb1"), s(50, "vb1"), s(40, "hp"), s(11, "hp")]
    }
    fn world<'a>(procs: &'a [Proc], sess: &'a [Sess], outs: &'a [(String, String)], own_sound: bool, per_app: bool) -> World<'a> {
        World { procs, sessions: sess, outputs: outs, default_output: Some("vb3"), own_pid: 10, own_sound, per_app, split: false }
    }
    fn pids(l: &[Lane]) -> Vec<u32> {
        let mut v: Vec<u32> = l
            .iter()
            .map(|x| match x {
                Lane::Include { pid, .. } | Lane::Exclude { pid } => *pid,
                Lane::Endpoint { .. } => 0,
            })
            .collect();
        v.sort();
        v
    }

    #[test]
    fn every_output_without_a_router_is_one_stream_without_lastshot() {
        let pr: Vec<Proc> = procs().into_iter().filter(|x| x.exe != "voicemeeter8x64.exe").collect();
        let ss = sessions();
        let o = outs();
        let pl = plan(&AppAudio::All, &world(&pr, &ss, &o, false, true));
        assert_eq!(pl.lanes, vec![Lane::Exclude { pid: 10 }]);
        assert_eq!(pl.router_left_out, None);
    }

    #[test]
    fn separate_tracks_add_one_side_stream_per_app_beside_a_mixed_stream() {
        // No router: every app in one stream for the mix, and each app with
        // sound on its own beside it (never Lastshot's viewer).
        let pr: Vec<Proc> = procs().into_iter().filter(|x| x.exe != "voicemeeter8x64.exe").collect();
        let ss: Vec<Sess> = sessions().into_iter().filter(|x| x.pid != 40).collect();
        let o = outs();
        let mut w = world(&pr, &ss, &o, false, true);
        assert!(plan(&AppAudio::All, &w).side.is_empty(), "off: nothing extra opens");
        w.split = true;
        let pl = plan(&AppAudio::All, &w);
        assert_eq!(pl.lanes, vec![Lane::Exclude { pid: 10 }], "the mix is unchanged");
        assert_eq!(pids(&pl.side), vec![21, 32, 50]);
        // Apps picked one by one are their own tracks already: nothing beside them.
        let pl = plan(&AppAudio::Apps { exes: vec!["discord.exe".into()] }, &w);
        assert!(pl.side.is_empty());
        // The default output only: the apps playing on it.
        let pl = plan(&AppAudio::DefaultOutput, &w);
        assert_eq!(pl.lanes, vec![Lane::Endpoint { id: "vb3".into() }]);
        assert_eq!(pids(&pl.side), vec![32]);
        // Without per-app sound there is nothing to split.
        w.per_app = false;
        assert!(plan(&AppAudio::All, &w).side.is_empty());
        assert!(plan(&AppAudio::DefaultOutput, &w).side.is_empty());
        // Voicemeeter on the default output: the apps on its inputs are heard there too.
        let pr = procs();
        let ss = vec![s(32, "vb1"), s(21, "vb1"), s(40, "vb3"), s(11, "hp")];
        let mut w = world(&pr, &ss, &o, false, true);
        w.split = true;
        assert_eq!(pids(&plan(&AppAudio::DefaultOutput, &w).side), vec![21, 32]);
    }

    #[test]
    fn every_output_with_voicemeeter_records_each_app_once_and_never_the_viewer() {
        let pr = procs();
        let ss = sessions();
        let o = outs();
        let pl = plan(&AppAudio::All, &world(&pr, &ss, &o, false, true));
        // Valorant (its tree top with a session: the shipping exe), Discord's
        // voice child, Spotify; not Voicemeeter's copy, not Lastshot's viewer.
        assert_eq!(pids(&pl.lanes), vec![21, 32, 50]);
        assert_eq!(pl.router_left_out.as_deref(), Some("voicemeeter8x64.exe"));
        // With Lastshot's own sound wanted, one stream again (only the router left out).
        let pl = plan(&AppAudio::All, &world(&pr, &ss, &o, true, true));
        assert_eq!(pl.lanes, vec![Lane::Exclude { pid: 40 }]);
    }

    #[test]
    fn chosen_outputs_record_the_apps_on_them_once() {
        let pr = procs();
        let ss = sessions();
        let o = outs();
        // Only VB3: Valorant.
        let pl = plan(&AppAudio::Outputs { ids: vec!["vb3".into()] }, &world(&pr, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![32]);
        // VB1 and VB3: Valorant, Discord, Spotify.
        let pl = plan(&AppAudio::Outputs { ids: vec!["vb1".into(), "vb3".into()] }, &world(&pr, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![21, 32, 50]);
        // VB1 and the headphones: Voicemeeter's copy would repeat VB1, so it is
        // left out; the viewer on the headphones too.
        let pl = plan(&AppAudio::Outputs { ids: vec!["vb1".into(), "hp".into()] }, &world(&pr, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![21, 50]);
        assert_eq!(pl.router_left_out.as_deref(), Some("voicemeeter8x64.exe"));
        // Only the headphones: Voicemeeter's copy is the only copy, so it is recorded.
        let pl = plan(&AppAudio::Outputs { ids: vec!["hp".into()] }, &world(&pr, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![40]);
        assert_eq!(pl.router_left_out, None);
        // An unplugged choice is said, not dropped.
        let pl = plan(&AppAudio::Outputs { ids: vec!["tv".into(), "vb3".into()] }, &world(&pr, &ss, &o, false, true));
        assert_eq!(pl.missing_outputs, vec!["tv".to_string()]);
    }

    #[test]
    fn chosen_apps_follow_the_app_wherever_it_plays() {
        let pr = procs();
        let ss = sessions();
        let o = outs();
        let m = AppAudio::Apps { exes: vec!["VALORANT.exe".into(), "Discord.exe".into(), "obs64.exe".into()] };
        let pl = plan(&m, &world(&pr, &ss, &o, false, true));
        // The launcher's child tree (VALORANT.exe -> the shipping exe), Discord's top process.
        assert_eq!(pids(&pl.lanes), vec![20, 31]);
        assert_eq!(pl.waiting_apps, vec!["obs64.exe".to_string()]);
    }

    #[test]
    fn every_app_except_some_leaves_their_whole_tree_out() {
        let pr = procs();
        let ss = sessions();
        let o = outs();
        let pr2: Vec<Proc> = pr.iter().filter(|x| x.exe != "voicemeeter8x64.exe").cloned().collect();
        let ss: Vec<Sess> = ss.into_iter().filter(|x| x.pid != 40).collect();
        let m = AppAudio::AllExcept { exes: vec!["discord.exe".into(), "spotify.exe".into()] };
        let pl = plan(&m, &world(&pr2, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![32]);
        // A launcher that started a left-out game cannot be taken whole: said, not recorded.
        let mut pr3 = pr2.clone();
        pr3.push(p(60, 1, "steam.exe"));
        pr3.push(p(61, 60, "cs2.exe"));
        let ss3 = vec![s(60, "vb3"), s(61, "vb3"), s(32, "vb3")];
        let pl = plan(&AppAudio::AllExcept { exes: vec!["cs2.exe".into()] }, &world(&pr3, &ss3, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![32]);
        assert_eq!(pl.not_split, vec!["steam.exe".to_string()]);
        // Old one-app profiles read as the lists.
        let pl = plan(&AppAudio::Except { exe: "discord.exe".into() }, &world(&pr2, &ss, &o, false, true));
        assert_eq!(pids(&pl.lanes), vec![32, 50]);
    }

    #[test]
    fn without_per_app_sound_it_falls_back_to_outputs_and_says_double_sound() {
        let pr = procs();
        let ss = sessions();
        let o = outs();
        let pl = plan(&AppAudio::All, &world(&pr, &ss, &o, false, false));
        assert!(pl.fell_back);
        assert_eq!(pl.lanes, vec![Lane::Endpoint { id: "vb3".into() }]);
        let pl = plan(&AppAudio::Outputs { ids: vec!["vb1".into(), "hp".into()] }, &world(&pr, &ss, &o, false, false));
        assert_eq!(pl.lanes.len(), 2);
        assert_eq!(pl.double, Some(("VB1 (VB-Audio Voicemeeter VAIO)".into(), "Headphones (Arctis Nova 7)".into())));
        let pl = plan(&AppAudio::DefaultOutput, &world(&pr, &ss, &o, false, true));
        assert_eq!(pl.lanes, vec![Lane::Endpoint { id: "vb3".into() }]);
    }

    #[test]
    fn new_kinds_have_a_plain_json_shape() {
        let v: AppAudio = serde_json::from_str(r#"{"kind":"outputs","ids":["a","b"]}"#).unwrap();
        assert_eq!(v, AppAudio::Outputs { ids: vec!["a".into(), "b".into()] });
        let v: AppAudio = serde_json::from_str(r#"{"kind":"allExcept","exes":["Discord.exe"]}"#).unwrap();
        assert_eq!(v.normalized(), AppAudio::AllExcept { exes: vec!["Discord.exe".into()] });
        assert_eq!(AppAudio::Outputs { ids: vec![] }.normalized(), AppAudio::All);
    }
}
