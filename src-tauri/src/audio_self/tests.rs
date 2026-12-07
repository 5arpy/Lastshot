use super::*;

fn p(pid: u32, ppid: u32, exe: &str) -> Proc {
    Proc { pid, ppid, exe: exe.into() }
}

fn procs() -> Vec<Proc> {
    vec![
        p(1, 0, "explorer.exe"),
        p(20, 1, "lastshot.exe"),
        p(21, 20, "msedgewebview2.exe"), // browser
        p(22, 21, "msedgewebview2.exe"), // audio service
        p(23, 21, "msedgewebview2.exe"), // renderer
        p(10, 1, "ms-teams.exe"),
        p(11, 10, "msedgewebview2.exe"),
        p(12, 11, "msedgewebview2.exe"),
    ]
}

#[test]
fn lastshots_tree_is_lastshot_and_every_webview_it_started() {
    let own = tree_of(&procs(), 20, |_| 0);
    assert_eq!(own, HashSet::from([20, 21, 22, 23]));
}

#[test]
fn another_webview_apps_tree_is_never_lastshots() {
    let own = tree_of(&procs(), 20, |_| 0);
    for pid in [1, 10, 11, 12] {
        assert!(!own.contains(&pid), "{pid}");
    }
}

#[test]
fn a_dead_root_or_a_reused_parent_pid_is_not_lastshot() {
    // Lastshot is gone from the snapshot: nothing is its.
    assert!(tree_of(&procs(), 99, |_| 0).is_empty());
    // pid 30's real parent died and Lastshot got its pid later: older than
    // Lastshot, so not Lastshot's child.
    let mut ps = procs();
    ps.push(p(30, 20, "msedgewebview2.exe"));
    ps.push(p(31, 30, "msedgewebview2.exe"));
    let started = |pid| match pid {
        20 => 1000,
        30 => 500,
        31 => 600,
        _ => 2000,
    };
    let own = tree_of(&ps, 20, started);
    assert!(!own.contains(&30) && !own.contains(&31));
    assert!(own.contains(&22));
}

#[test]
fn a_parent_cycle_ends() {
    let own = tree_of(&[p(5, 6, "a.exe"), p(6, 5, "b.exe")], 5, |_| 0);
    assert_eq!(own, HashSet::from([5, 6]));
}

#[test]
fn own_streams_are_hidden_and_never_on_guid_null() {
    assert_eq!(HIDDEN_SESSION_FLAGS & 0x2000_0000, 0x2000_0000, "DISPLAY_HIDE");
    assert_eq!(HIDDEN_SESSION_FLAGS & 0x1000_0000, 0x1000_0000, "EXPIREWHENUNOWNED");
    // Not a stream flag (those are the low bits Initialize also takes).
    assert_eq!(HIDDEN_SESSION_FLAGS & 0x0fff_ffff, 0);
    let (a, b) = (fresh_session_guid(), fresh_session_guid());
    assert_ne!(a, 0);
    assert_ne!(a, b);
    for g in [GROUP_GUID, CONTEXT_GUID, CHIME_SESSION_GUID] {
        assert_ne!(g, 0);
    }
    assert_ne!(GROUP_GUID, CHIME_SESSION_GUID);
}

#[test]
fn chime_gain_is_lastshots_volume_times_mute() {
    assert_eq!(chime_gain(0.5, false), 0.5);
    assert_eq!(chime_gain(0.5, true), 0.0);
    assert_eq!(chime_gain(2.0, false), 1.0);
    assert_eq!(chime_gain(-1.0, false), 0.0);
    assert_eq!(chime_gain(f32::NAN, false), 1.0);
    assert_eq!(apply_gain(&[1000, -1000, i16::MAX, i16::MIN], 0.5), vec![500, -500, 16384, -16384]);
    assert_eq!(apply_gain(&[1000], 0.0), vec![0]);
    assert_eq!(apply_gain(&[i16::MIN], 1.0), vec![i16::MIN]);
}

#[test]
fn the_chimes_parse_and_broken_wavs_do_not() {
    let w = crate::startup::chime_wav();
    let pcm = parse_wav(&w).expect("the save chime parses");
    assert_eq!(pcm.channels, 1);
    assert!(pcm.rate >= 8000 && !pcm.samples.is_empty());
    assert!(parse_wav(b"RIFF").is_none());
    assert!(parse_wav(&w[..30]).is_none());
    let mut odd = w.clone();
    odd[34] = 8; // 8-bit
    assert!(parse_wav(&odd).is_none());
}

#[test]
fn sound_settings_read_old_and_broken_files() {
    let s: LastshotSound = serde_json::from_str("{}").unwrap();
    assert_eq!(s, LastshotSound::default());
    assert_eq!(s.volume, 1.0);
    let s: LastshotSound = serde_json::from_str(r#"{"volume":0.4,"mute":true,"output":"{0.0.0.00000000}.{x}","outputName":"Headphones"}"#).unwrap();
    assert_eq!((s.volume, s.mute, s.output_name.as_str()), (0.4, true, "Headphones"));
    assert_eq!(LastshotSound::clean_volume(f32::INFINITY), None);
    assert_eq!(LastshotSound::clean_volume(1.5), Some(1.0));
}

#[test]
fn the_report_counts_stale_routes_and_unnamed_rows() {
    let named = SessionInfo { pid: 22, named: true, state: "active".into(), ..Default::default() };
    let unnamed = SessionInfo { pid: 23, state: "inactive".into(), ..Default::default() };
    let own = SessionInfo { pid: 20, lastshot_process: true, state: "active".into(), hidden: Some(true), ..Default::default() };
    let expired = SessionInfo { pid: 24, state: "expired".into(), ..Default::default() };
    let route = RouteInfo { exe: "msedgewebview2.exe".into(), kind: "windowRuntime".into(), output: Some("x".into()), pids: vec![21], ..Default::default() };
    let r = SelfReport { sessions: vec![own, named, unnamed, expired], routes: vec![route], ..Default::default() }.finish();
    assert!(r.stale_routes);
    assert_eq!(r.unnamed, 1);
    assert!(!r.sessions[0].lastshot_process, "the windows' sound comes first");
    let v = serde_json::to_value(&r).unwrap();
    for k in ["sound", "watching", "ownPids", "sessions", "streams", "routes", "retiredRules", "staleRoutes", "unnamed"] {
        assert!(v.get(k).is_some(), "{k}");
    }
    let s = &v["sessions"][0];
    for k in ["pid", "exe", "lastshotProcess", "endpoint", "endpointId", "displayName", "iconPath", "grouped", "named", "hidden", "state", "volume", "mute"] {
        assert!(s.get(k).is_some(), "{k}");
    }
    assert!(v["routes"][0].get("sharedWith").is_some());
    let clean = SelfReport { routes: vec![RouteInfo::default()], ..Default::default() }.finish();
    assert!(!clean.stale_routes);
}

#[test]
fn stream_notes_keep_the_last_open_per_stream() {
    note_stream(OwnStream::AppSound, false, "refused");
    note_stream(OwnStream::AppSound, true, "");
    let n: Vec<_> = stream_notes().into_iter().filter(|n| n.stream == OwnStream::AppSound).collect();
    assert_eq!(n.len(), 1);
    assert!(n[0].hidden);
}
