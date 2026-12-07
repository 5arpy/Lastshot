//! discord.rs tests (moved out of discord.rs, unchanged, to keep it under 100 KB).

use super::*;
use crate::game_app::{OwnApp, OwnCard};
use crate::settings::{AwayMode, CardMode};

const OWN: u32 = 1000;
const T0: u64 = 1_700_000_000;

fn view(replay: bool, rec: Option<bool>, button: bool) -> View {
    View { enabled: true, show_button: button, replay_on: replay, recording: rec, pro: false }
}

fn game(pid: u32, own: bool) -> GameNow {
    GameNow {
        name: "Valorant".into(),
        pid,
        exe: "valorant-win64-shipping.exe".into(),
        started_unix: T0,
        // A game's own card is its own Discord app with art (T74, C30): the
        // SDK alone is no card of its own (see sdk_only).
        own_card: own.then(own_app),
        icon: Some("https://cdn.example.invalid/valorant.png".into()),
        ..Default::default()
    }
}

fn raw(v: View, g: Option<GameNow>) -> Raw {
    Raw { view: v, show_idle: false, second_card: false, game: g, away: false, away_mode: AwayMode::Away, front_pid: 0 }
}

/// A game's own Discord app with its card picture (what `OwnCard::sends` needs).
fn own_app() -> OwnCard {
    OwnCard { sdk: None, ipc: true, app: Some(OwnApp { id: "708019597483442218".into(), name: "Aiming.Pro".into(), asset_url: Some("https://cdn.discordapp.com/app-assets/708019597483442218/1.png".into()), icon_url: None }) }
}

/// Valorant's files: Discord's SDK beside the exe, no app of its own (T74, U7).
fn sdk_only() -> OwnCard {
    OwnCard { sdk: Some("discord_partner_sdk.dll".into()), ipc: false, app: None }
}

#[test]
fn sdk_only_gets_ours_and_says_why() {
    // T74, T77, R36 (U7): Valorant ships the SDK and shows no details of its
    // own: Lastshot's card goes out under its pid, and Status says why in the
    // user's words; own_card words say what was found, never "sends".
    let mut core = Core::new(Vec::new());
    let mut g = game(4242, false);
    g.own_card = Some(sdk_only());
    g.seen_unix = T0;
    let r = raw(view(true, None, true), Some(g));
    let (c, label) = plan(&r, OWN, T0 + 1, Tweaks::default(), None);
    assert_eq!((c.map(|c| c.pid), label), (Some(4242), "ours"));
    core.tick(&r, Clock { ms: 0, unix: T0 + 1 });
    let s = &core.status;
    assert_eq!(s.card_why, "Valorant: shows no details of its own, so Lastshot's card is on");
    assert_eq!((s.card.as_str(), s.details.as_str()), ("ours", discord_card::CLIPPING));
    assert_eq!(s.own_card, Value::Bool(false), "the SDK alone is not an own card");
    let j = serde_json::to_value(s).unwrap();
    assert_eq!(j["cardWhy"], json!("Valorant: shows no details of its own, so Lastshot's card is on"));
    assert_eq!(j["lastFront"], json!(false));
}

#[test]
fn modes_and_verdicts_agree() {
    // I16, R33: for every mode and verdict, what plan() sends, Status.card and
    // Status.cardWhy say the same thing: "is on" only when ours goes out,
    // "beside" only for the second card, nothing sent on Never or an own card.
    let verdicts: [(&str, Option<OwnCard>); 4] = [("own", Some(own_app())), ("sdk", Some(sdk_only())), ("none", Some(OwnCard::default())), ("looking", None)];
    for mode in [CardMode::Automatic, CardMode::Always, CardMode::Never] {
        for (vk, v) in verdicts.iter() {
            for second in [false, true] {
                let mut g = game(4242, false);
                g.own_card = v.clone();
                g.mode = mode;
                g.seen_unix = T0;
                let now = T0 + 2;
                let mut r = raw(view(true, None, true), Some(g));
                r.second_card = second;
                let (c, label) = plan(&r, OWN, now, Tweaks::default(), None);
                let mut core = Core::new(Vec::new());
                core.tick(&r, Clock { ms: 0, unix: now });
                let w = core.status.card_why.clone();
                let at = format!("{mode:?} {vk} second={second}: {label} {w:?}");
                assert_eq!(core.status.card, label, "{at}");
                assert!(w.starts_with("Valorant: "), "{at}");
                match label {
                    "ours" => assert!(c.as_ref().is_some_and(|c| c.pid == 4242) && w.ends_with("card is on"), "{at}"),
                    "second" => assert!(c.as_ref().is_some_and(|c| c.pid == OWN) && w.contains("beside it"), "{at}"),
                    "none" => assert!(c.is_none() && !w.contains("is on") && (w.contains("Never") || w.contains("leaves it alone")), "{at}"),
                    "waiting" => assert!(c.is_none() && !w.contains("is on"), "{at}"),
                    other => panic!("{at}: label {other}"),
                }
                match (mode, *vk) {
                    (CardMode::Never, _) => assert_eq!(label, "none", "{at}"),
                    (CardMode::Always, _) => assert_eq!(label, "ours", "{at}"),
                    (_, "own") => assert_eq!(label, if second { "waiting" } else { "none" }, "{at}"),
                    (_, "looking") => assert_eq!(label, "waiting", "{at}"),
                    _ => assert_eq!(label, "ours", "{at}"),
                }
            }
        }
    }
    // Replay off: no game words beside "off" (the replay says why).
    let r = raw(view(false, None, true), Some(game(4242, false)));
    let mut core = Core::new(Vec::new());
    core.tick(&r, Clock { ms: 0, unix: T0 });
    assert_eq!((core.status.card.as_str(), core.status.card_why.as_str()), ("off", ""));
}

#[test]
fn last_front_only_for_the_game_last_in_front() {
    // T81, T83, R34: Status.lastFront is true only while another app is in
    // front and the game shown was the last one in front (same pid and start).
    const BROWSER: u32 = 777;
    let mut core = Core::new(Vec::new());
    let tick = |core: &mut Core, g: GameNow, front: u32, ms: u64| {
        let mut r = raw(view(true, None, true), Some(g));
        r.front_pid = front;
        core.tick(&r, Clock { ms, unix: T0 });
        core.status.last_front
    };
    // Picked as the newest started, never in front: not "last in front".
    assert!(!tick(&mut core, game(4242, false), BROWSER, 0));
    // In front: not "last in front"; then a browser in front: it is.
    assert!(!tick(&mut core, game(4242, false), 4242, 1000));
    assert!(tick(&mut core, game(4242, false), BROWSER, 2000));
    assert!(tick(&mut core, game(4242, false), BROWSER, 3000), "kept while the browser stays");
    // Front not readable: no claim.
    assert!(!tick(&mut core, game(4242, false), 0, 4000));
    // The pid reused by another process (another start): not the same game.
    let mut other = game(4242, false);
    other.started_unix = T0 + 99;
    assert!(!tick(&mut core, other, BROWSER, 5000));
    // Another game shown that was never in front: no.
    assert!(!tick(&mut core, game(5151, false), BROWSER, 6000));
    let j = serde_json::to_value(&core.status).unwrap();
    assert!(j.get("lastFront").is_some() && j.get("cardWhy").is_some());
}

#[test]
fn a_kept_game_on_never_or_its_own_card_sends_nothing() {
    // T82 (U8, F36): Valorant last in front, a browser in front now. Ours went
    // out; set to Never (or found to show its own card): one clear for its pid,
    // then nothing, Status still names Valorant (last in front) and why.
    for change in ["never", "own"] {
        let mut d = Sends::default();
        let t = Tweaks::default();
        let mut core = Core::new(Vec::new());
        let mut r = raw(view(true, None, true), Some(game(4242, false)));
        r.front_pid = 4242;
        core.tick(&r, Clock { ms: 0, unix: T0 });
        let (w, _) = plan(&r, OWN, T0, t, None);
        assert_eq!(kinds(&d.step(0, w.as_ref(), t)), [("set", 4242)]);
        let mut g = game(4242, false);
        match change {
            "never" => g.mode = CardMode::Never,
            _ => g.own_card = Some(own_app()),
        }
        let mut r = raw(view(true, None, true), Some(g));
        r.front_pid = 777;
        let (w, label) = plan(&r, OWN, T0 + 3, t, None);
        assert_eq!((w.is_none(), label), (true, "none"), "{change}");
        assert_eq!(kinds(&d.step(3_000, w.as_ref(), t)), [("clear", 4242)], "{change}: one clear, under its own pid");
        for ms in [4_000, 9_000, 30_000] {
            assert!(d.step(ms, w.as_ref(), t).is_empty(), "{change}: nothing after the clear");
        }
        core.tick(&r, Clock { ms: 3_000, unix: T0 + 3 });
        let s = &core.status;
        assert!(s.last_front && s.game && s.game_name == "Valorant" && s.card == "none" && s.details.is_empty(), "{change}: {s:?}");
        assert!(if change == "never" { s.card_why.contains("Never") } else { s.card_why.contains("leaves it alone") }, "{change}: {}", s.card_why);
    }
}

#[test]
fn plan_follows_the_card_policy() {
    let t = Tweaks::default();
    // No game: nothing (T2), whatever Lastshot does.
    for v in [view(true, None, true), view(false, Some(false), true), view(false, None, true)] {
        assert_eq!(plan(&raw(v, None), OWN, T0, t, None), (None, ""));
    }
    // A game with no own card: ours, under the game's pid (T5a), in the user's words (T3).
    let (c, l) = plan(&raw(view(true, None, true), Some(game(4242, false))), OWN, T0 + 3, t, None);
    let c = c.unwrap();
    assert_eq!((c.pid, l), (4242, "ours"));
    assert_eq!(c.activity["name"], "Valorant");
    assert_eq!(c.activity["details"], discord_card::CLIPPING);
    assert_eq!(c.activity["timestamps"]["start"], T0);
    assert_eq!(c.activity["buttons"][0]["label"], discord_card::BUTTON_LABEL);
    // Recording: its words.
    let (c, _) = plan(&raw(view(true, Some(false), false), Some(game(4242, false))), OWN, T0, t, None);
    assert_eq!(c.as_ref().unwrap().activity["details"], discord_card::RECORDING);
    assert!(c.unwrap().activity.get("buttons").is_none(), "button off: none (T23)");
    // Replay off, no recording: nothing, and Settings says why (T24).
    assert_eq!(plan(&raw(view(false, None, true), Some(game(4242, false))), OWN, T0, t, None), (None, "off"));
    // A game with its own card: nothing from us (T31) ...
    assert_eq!(plan(&raw(view(true, None, true), Some(game(4242, true))), OWN, T0 + 30, t, None), (None, "none"));
    // ... unless the second-card switch is on: after 10 s, never under the game's pid.
    let mut r = raw(view(true, None, true), Some(game(4242, true)));
    r.second_card = true;
    assert_eq!(plan(&r, OWN, T0 + 3, t, None), (None, "waiting"));
    let (c, l) = plan(&r, OWN, T0 + 10, t, None);
    assert_eq!((c.unwrap().pid, l), (OWN, "second"));
    // The hidden switch and a refusal of the game's pid: our own pid.
    let r = raw(view(true, None, true), Some(game(4242, false)));
    assert_eq!(plan(&r, OWN, T0, Tweaks::parse("pid"), None).0.unwrap().pid, OWN);
    assert_eq!(plan(&r, OWN, T0, t, Some(4242)).0.unwrap().pid, OWN);
    assert_eq!(plan(&r, OWN, T0, t, Some(7)).0.unwrap().pid, 4242, "a refusal of another game's pid does not count");
    // The switch off: nothing at all.
    let mut r = raw(view(true, None, true), Some(game(4242, false)));
    r.view.enabled = false;
    assert_eq!(plan(&r, OWN, T0, t, None), (None, ""));
}

#[test]
fn idle_only_when_switched_on() {
    let t = Tweaks::default();
    let mut r = raw(view(true, None, true), None);
    assert_eq!(plan(&r, OWN, T0, t, None), (None, ""), "idle switch off: nothing without a game (T30)");
    r.show_idle = true;
    let (c, l) = plan(&r, OWN, T0, t, None);
    let c = c.unwrap();
    assert_eq!((c.pid, l), (OWN, "idle"));
    assert!(c.activity.get("name").is_none(), "never a frame named Lastshot (T2)");
    assert_eq!(c.activity["details"], discord_card::IDLE_CLIPPING);
    assert_eq!(c.activity["assets"]["large_image"], discord_card::LASTSHOT_IMAGE);
    assert_eq!(c.activity["buttons"][0]["url"], discord_card::DOWNLOAD_URL);
    r.view.recording = Some(true);
    let c = plan(&r, OWN, T0, t, None).0.unwrap();
    assert_eq!((c.activity["details"].as_str(), c.activity["state"].as_str()), (Some(discord_card::IDLE_RECORDING), Some(discord_card::PAUSED)));
    // Idle on, but Lastshot neither clips nor records: nothing.
    r.view.recording = None;
    r.view.replay_on = false;
    assert_eq!(plan(&r, OWN, T0, t, None), (None, ""));
    // Pro: no button, "Lastshot Pro".
    r.view.replay_on = true;
    r.view.pro = true;
    let c = plan(&r, OWN, T0, t, None).0.unwrap();
    assert!(c.activity.get("buttons").is_none());
    assert_eq!(c.activity["assets"]["large_text"], discord_card::SMALL_TEXT_PRO);
}

#[test]
fn the_idle_card_is_one_record_with_the_old_bytes() {
    // R22, C11: idle_card + frame makes exactly what idle_activity made.
    let mut r = raw(view(true, None, true), None);
    r.show_idle = true;
    let c = plan(&r, OWN, T0, Tweaks::default(), None).0.unwrap();
    let old = json!({
        "type": 0,
        "details": discord_card::IDLE_CLIPPING,
        "assets": { "large_image": discord_card::LASTSHOT_IMAGE, "large_text": discord_card::SMALL_TEXT },
        "buttons": [{ "label": discord_card::BUTTON_LABEL, "url": discord_card::DOWNLOAD_URL }],
    });
    assert_eq!(c.activity, old);
    assert_eq!(discord_card::frame(&c.record), Some(c.activity.clone()), "the record makes the frame");
}

#[test]
fn a_b_a_keeps_each_games_start() {
    // T61, R21, U4: Roblox -> Aiming.Pro -> Roblox: every switch frame
    // carries its game's own start; the timer never resets on alt-tab.
    let t = Tweaks::default();
    let mut a = game(4242, false);
    a.started_unix = 1_796_000_000;
    let mut b = game(5353, false);
    b.started_unix = 1_796_000_500;
    let mut s = Sends::default();
    let mut starts = Vec::new();
    for (i, g) in [&a, &b, &a, &b, &a].iter().enumerate() {
        let (w, _) = plan(&raw(view(true, None, true), Some((*g).clone())), OWN, 1_796_001_000 + i as u64, t, None);
        let w = w.unwrap();
        assert_eq!(w.record.start, g.started_unix);
        for o in s.step(i as u64 * 1_000, Some(&w), t) {
            assert_ne!(o.kind, "clear", "never a clear on a switch");
            starts.push((o.pid, o.activity.unwrap()["timestamps"]["start"].as_u64()));
        }
    }
    assert_eq!(starts, vec![(4242, Some(a.started_unix)), (5353, Some(b.started_unix)), (4242, Some(a.started_unix)), (5353, Some(b.started_unix))]);
}

#[test]
fn away_says_away_on_the_second_line() {
    // T69: the record's state says "Away"; the first line stays.
    let mut r = raw(view(true, None, true), Some(game(4242, false)));
    r.away = true;
    let c = plan(&r, OWN, T0, Tweaks::default(), None).0.unwrap();
    assert_eq!((c.activity["details"].as_str(), c.activity["state"].as_str()), (Some(discord_card::CLIPPING), Some(AWAY)));
    r.away = false;
    let c = plan(&r, OWN, T0, Tweaks::default(), None).0.unwrap();
    assert!(c.activity.get("state").is_none(), "back: the line goes");
    // Idle card too.
    let mut i = raw(view(true, None, true), None);
    i.show_idle = true;
    i.away = true;
    assert_eq!(plan(&i, OWN, T0, Tweaks::default(), None).0.unwrap().record.state.as_deref(), Some(AWAY));
}

#[test]
fn away_with_hide_sends_nothing_and_comes_back_at_once() {
    // U8: the user chose "show nothing while away": no card, the label says why.
    let mut r = raw(view(true, None, true), Some(game(4242, false)));
    r.away = true;
    r.away_mode = AwayMode::Hide;
    let (c, why) = plan(&r, OWN, T0, Tweaks::default(), None);
    assert!(c.is_none(), "away + hide: nothing goes out");
    assert_eq!(why, "away");
    // Back: the same plan makes the card again, no "Away" line.
    r.away = false;
    let c = plan(&r, OWN, T0, Tweaks::default(), None).0.unwrap();
    assert!(c.activity.get("state").is_none());
    // The idle card (no game) hides too.
    let mut i = raw(view(true, None, true), None);
    i.show_idle = true;
    i.away = true;
    i.away_mode = AwayMode::Hide;
    assert_eq!(plan(&i, OWN, T0, Tweaks::default(), None), (None, "away"));
}

#[test]
fn away_hide_clears_the_card_and_back_sets_it_again() {
    // The pacing: shown, then nothing wanted = one clear at once, then set again.
    let mut s = Sends::default();
    let mut r = raw(view(true, None, true), Some(game(4242, false)));
    let card = plan(&r, OWN, T0, Tweaks::default(), None).0;
    assert_eq!(s.step(0, card.as_ref(), Tweaks::default())[0].kind, "set");
    r.away = true;
    r.away_mode = AwayMode::Hide;
    let none = plan(&r, OWN, T0, Tweaks::default(), None).0;
    let out = s.step(1_000, none.as_ref(), Tweaks::default());
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].kind, "clear");
    r.away = false;
    let back = plan(&r, OWN, T0, Tweaks::default(), None).0;
    assert_eq!(s.step(2_000, back.as_ref(), Tweaks::default())[0].kind, "set");
}

#[test]
fn the_away_choice_per_game_beats_the_global_one() {
    use crate::settings::GameCard;
    let card = |a| GameCard { exe: "x.exe".into(), away: a, ..Default::default() };
    assert_eq!(away_mode_for(AwayMode::Hide, None), AwayMode::Hide);
    assert_eq!(away_mode_for(AwayMode::Away, None), AwayMode::Away);
    // Keep and Automatic are never the global choice.
    assert_eq!(away_mode_for(AwayMode::Keep, None), AwayMode::Hide);
    assert_eq!(away_mode_for(AwayMode::Automatic, None), AwayMode::Hide);
    assert_eq!(away_mode_for(AwayMode::Hide, Some(&card(AwayMode::Automatic))), AwayMode::Hide);
    assert_eq!(away_mode_for(AwayMode::Hide, Some(&card(AwayMode::Keep))), AwayMode::Keep);
    assert_eq!(away_mode_for(AwayMode::Hide, Some(&card(AwayMode::Away))), AwayMode::Away);
    assert_eq!(away_mode_for(AwayMode::Away, Some(&card(AwayMode::Hide))), AwayMode::Hide);
    // A row with only an away choice survives the cleaning; a plain one does not.
    assert_eq!(GameCard::clean_all(vec![card(AwayMode::Keep)]).len(), 1);
    assert!(GameCard::clean_all(vec![card(AwayMode::Automatic)]).is_empty());
}

#[test]
fn the_idle_rule() {
    // Idle for the minutes, not recording, not Keep, nothing else full screen.
    assert!(away_now(true, false, AwayMode::Hide, false));
    assert!(away_now(true, false, AwayMode::Away, false));
    assert!(!away_now(false, false, AwayMode::Hide, false), "input in the last minutes");
    assert!(!away_now(true, true, AwayMode::Hide, false), "never while recording");
    assert!(!away_now(true, false, AwayMode::Keep, false), "this game keeps showing");
    assert!(!away_now(true, false, AwayMode::Hide, true), "a full-screen video in another app is watching");
}

#[test]
fn a_new_front_window_ticks_within_250_ms() {
    // T55, I8, R18 (fake clock, 250 ms looks): a tick each second; a new
    // front window or the away bit ticks at the next look; never more
    // than one tick per look.
    let mut p = Pace::default();
    let mut ticks = Vec::new();
    for ms in (0..5_000u64).step_by(250) {
        let front = if ms >= 1_250 { 2 } else { 1 } | if ms >= 3_500 { 1 << 63 } else { 0 };
        if p.due(ms, front) {
            ticks.push(ms);
        }
    }
    assert_eq!(ticks, vec![0, 1_000, 1_250, 2_250, 3_250, 3_500, 4_500]);
    // Alt-tab spam (a new window every look): one tick per look, at most 4 a second.
    let mut q = Pace::default();
    let n = (0..4_000u64).step_by(250).filter(|&ms| q.due(ms, ms)).count();
    assert_eq!(n, 16);
}

#[test]
fn retry_sends_again_within_the_window() {
    // T40, R19: Retry sends the card again (an update, never a clear
    // first) and the pacing window is kept: never past 5 frames in 20 s.
    let t = Tweaks::default();
    let mut s = Sends::default();
    let a = card(4242, "roblox");
    assert_eq!(kinds(&s.step(0, Some(&a), t)), [("set", 4242)]);
    let mut sent = 1;
    for ms in (1_000..20_000u64).step_by(1_000) {
        s.stale();
        sent += s.step(ms, Some(&a), t).len();
        let more = s.step(ms + 10, Some(&a), t);
        assert!(more.iter().all(|o| o.kind != "clear"));
        sent += more.len();
    }
    assert!(sent <= MAX_PER_WINDOW, "{sent} frames in 20 s");
    // Retry with the game's pid back: one switch frame from our pid.
    let mut r = Sends::default();
    r.step(0, Some(&card(OWN, "roblox")), t);
    r.stale();
    assert_eq!(kinds(&r.step(3_000, Some(&a), t)), [("switch", 4242)]);
}

#[test]
fn status_carries_the_record_discord_gets() {
    // C11, R23: the per-game line reaches Status as it reaches the frame.
    let mut core = Core::new(Vec::new());
    let mut g = game(4242, false);
    g.line = Some("Ranked grind".into());
    let r = raw(view(true, None, true), Some(g));
    core.tick(&r, Clock { ms: 0, unix: T0 });
    let (w, _) = plan(&r, core.own_pid, T0, core.tweaks, None);
    assert_eq!(core.status.record, w.map(|c| c.record));
    assert_eq!(Some(core.status.details.clone()), core.status.record.as_ref().and_then(|r| r.details.clone()));
    assert!(serde_json::to_string(&core.status).unwrap().contains("Ranked grind"));
    assert_eq!(core.status.refused_key, "", "not connected: no refusal");
    core.refused = "bad".into();
    core.refused_code = 4000;
    core.retry();
    assert!(core.refused.is_empty() && core.refused_code == 0 && core.refused_pid.is_none());
}

fn card(pid: u32, d: &str) -> Card {
    Card { pid, activity: json!({ "details": d }), record: Default::default() }
}

fn kinds(o: &[Out]) -> Vec<(&'static str, u32)> {
    o.iter().map(|o| (o.kind, o.pid)).collect()
}

#[test]
fn sends_set_at_once_again_at_5_and_20_s_and_clear_at_once() {
    let t = Tweaks::default();
    let mut s = Sends::default();
    let a = card(4242, "a");
    assert!(s.step(0, None, t).is_empty(), "nothing shown, nothing wanted: nothing sent");
    assert_eq!(kinds(&s.step(1000, Some(&a), t)), [("set", 4242)], "the tick it appears (T5b)");
    assert!(s.step(2000, Some(&a), t).is_empty());
    assert_eq!(kinds(&s.step(6000, Some(&a), t)), [("again", 4242)], "5 s (T5c)");
    for ms in (7000..21_000).step_by(1000) {
        assert!(s.step(ms, Some(&a), t).is_empty(), "{ms}");
    }
    assert_eq!(kinds(&s.step(21_000, Some(&a), t)), [("again", 4242)], "20 s (T5c)");
    assert!(s.step(60_000, Some(&a), t).is_empty(), "no more re-sends");
    // New words: after the gap, the newest wins.
    let b = card(4242, "b");
    assert_eq!(kinds(&s.step(61_000, Some(&b), t)), [("update", 4242)]);
    let c = card(4242, "c");
    assert!(s.step(62_000, Some(&c), t).is_empty(), "within the gap");
    assert_eq!(kinds(&s.step(64_000, Some(&c), t)), [("update", 4242)]);
    // Another pid (a switch, T50): one frame straight to the new card, never a clear first.
    let own = card(OWN, "c");
    assert_eq!(kinds(&s.step(64_500, Some(&own), t)), [("switch", OWN)]);
    // Nothing wanted: cleared at once even right after a send (R3, T11).
    assert_eq!(kinds(&s.step(64_600, None, t)), [("clear", OWN)]);
    assert!(s.step(64_700, None, t).is_empty(), "one clear only");
    // A new connection: set again at once.
    assert_eq!(kinds(&s.step(90_000, Some(&a), t)), [("set", 4242)]);
    s.reset_connection();
    assert_eq!(kinds(&s.step(90_100, Some(&a), t)), [("set", 4242)]);
}

#[test]
fn a_switch_is_one_frame_and_never_a_clear_first() {
    // T50, T55, F22, F25: Roblox (4242) -> Valorant (5353) -> Roblox: each
    // switch is one frame at once; an own-card game is one clear, then quiet.
    let t = Tweaks::default();
    let mut s = Sends::default();
    let roblox = card(4242, "roblox");
    let valorant = card(5353, "valorant");
    assert_eq!(kinds(&s.step(0, Some(&roblox), t)), [("set", 4242)]);
    assert_eq!(kinds(&s.step(1_000, Some(&valorant), t)), [("switch", 5353)], "no clear between the two cards");
    assert_eq!(kinds(&s.step(2_000, Some(&roblox), t)), [("switch", 4242)], "back: one frame again");
    // A full window: the old card stays (no gap) until there is room.
    let mut f = Sends::default();
    for (i, c) in [&roblox, &valorant, &roblox, &valorant].iter().enumerate() {
        f.step(i as u64 * 100, Some(c), t);
    }
    assert!(f.step(500, Some(&roblox), t).is_empty(), "no room: nothing, the shown card stays");
    assert_eq!(f.shown().map(|c| c.pid), Some(5353));
    assert_eq!(kinds(&f.step(20_100, Some(&roblox), t)), [("switch", 4242)], "room again: the switch goes");
    // An own-card game in front: one clear, then nothing on later ticks (T49).
    assert_eq!(kinds(&s.step(3_000, None, t)), [("clear", 4242)]);
    for ms in (4_000..30_000).step_by(1_000) {
        assert!(s.step(ms, None, t).is_empty(), "one clear only");
    }
}

#[test]
fn hidden_switches_hold_back_their_part() {
    assert_eq!(Tweaks::parse(""), Tweaks::default());
    assert_eq!(Tweaks::parse("pid, NOW;again"), Tweaks { game_pid: false, at_once: false, again: false });
    let t = Tweaks::parse("now,again");
    let mut s = Sends::default();
    let a = card(4242, "a");
    assert_eq!(kinds(&s.step(0, Some(&a), t)), [("set", 4242)], "nothing sent before: no gap to wait");
    assert_eq!(kinds(&s.step(1000, None, t)), [("clear", 4242)]);
    assert!(s.step(2000, Some(&a), t).is_empty(), "\"now\" off: waits the gap");
    assert_eq!(kinds(&s.step(4000, Some(&a), t)), [("set", 4242)]);
    assert!(s.step(30_000, Some(&a), t).is_empty(), "\"again\" off: no re-sends");
}

/// pc1 2026-12-04 17:00: a burst of 8 changes in 3 s (recording start,
/// pause, resume, stop, a game switch...) around the 5 s re-send: Discord
/// ends on the newest card, nothing goes past its limit (so nothing is
/// dropped), and the re-send never delays a real change.
#[test]
fn a_burst_of_changes_ends_on_the_newest_within_the_limit() {
    let t = Tweaks::default();
    let mut s = Sends::default();
    let mut frames: Vec<(u64, Out)> = Vec::new();
    let mut wanted = card(4242, "w-start");
    let mut last_change = 0;
    for now in (0..60_000u64).step_by(100) {
        // 8 changes in 2.8 s from 3.5 s, the 5 s re-send in the middle.
        if now >= 3_500 && (now - 3_500) % 400 == 0 && now < 3_500 + 8 * 400 {
            wanted = card(4242, &format!("w{}", (now - 3_500) / 400));
            last_change = now;
        }
        for o in s.step(now, Some(&wanted), t) {
            frames.push((now, o));
        }
    }
    assert_eq!(wanted.activity["details"], "w7");
    let times: Vec<u64> = frames.iter().map(|(t, _)| *t).collect();
    for (i, &a) in times.iter().enumerate() {
        let n = times[i..].iter().take_while(|&&b| b < a + WINDOW_MS).count();
        assert!(n <= MAX_PER_WINDOW, "{n} frames in 20 s from {a}: {times:?}");
    }
    // Discord holds the newest card: the last frame that carries words is w7,
    // and it went out within the gap after the last change.
    let newest = frames.iter().rev().find(|(_, o)| o.activity.is_some()).unwrap();
    assert_eq!(newest.1.activity.as_ref().unwrap()["details"], "w7", "{frames:?}");
    let w7_at = frames.iter().find(|(_, o)| o.activity.as_ref().is_some_and(|a| a["details"] == "w7")).unwrap().0;
    assert!(w7_at <= last_change + MIN_GAP_MS, "w7 at {w7_at}, last change {last_change}");
    // No re-send while a change waited.
    let mut shown = String::new();
    for (at, o) in &frames {
        let d = o.activity.as_ref().map(|a| a["details"].as_str().unwrap_or("").to_string()).unwrap_or_default();
        if o.kind == "again" {
            assert_eq!(d, shown, "again at {at} re-sent an old card");
        }
        shown = d;
    }
    // A change right after a re-send goes out at once, not after the gap.
    let mut s = Sends::default();
    let a = card(4242, "a");
    s.step(0, Some(&a), t);
    assert_eq!(kinds(&s.step(5_000, Some(&a), t)), [("again", 4242)]);
    assert_eq!(kinds(&s.step(5_100, Some(&card(4242, "b")), t)), [("update", 4242)], "a change never waits behind a re-send");
}

/// Whatever the app does, never more than Discord's 5 frames in 20 s, and
/// a clear is never held back (R2, R3).
#[test]
fn never_past_discords_limit_and_clears_never_wait() {
    let t = Tweaks::default();
    let mut s = Sends::default();
    let mut times: Vec<u64> = Vec::new();
    let mut seed = 12345u64;
    for i in 0..2000u64 {
        let now = i * 400;
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let r = (seed >> 33) % 7;
        let wanted = match r {
            0 => None,
            1 => Some(card(OWN, "x")),
            2 | 3 => Some(card(4242, "a")),
            _ => Some(card(4242, if r == 4 { "b" } else { "a" })),
        };
        let shown_before = s.shown().cloned();
        let out = s.step(now, wanted.as_ref(), t);
        if let Some(sb) = shown_before {
            match wanted.as_ref() {
                None => assert!(out.iter().any(|o| o.kind == "clear" && o.pid == sb.pid), "clear at once at {now}"),
                // A switch: the new card, or (no room) the old one kept; never a clear (T50).
                Some(w) if w.pid != sb.pid => {
                    assert!(out.iter().all(|o| o.kind != "clear"), "no clear on a switch at {now}");
                    assert!(out.iter().any(|o| o.kind == "switch" && o.pid == w.pid) || s.shown().map(|c| c.pid) == Some(sb.pid), "switched or kept at {now}");
                }
                _ => {}
            }
        }
        for _ in &out {
            times.push(now);
        }
    }
    for (i, &a) in times.iter().enumerate() {
        let n = times[i..].iter().take_while(|&&b| b < a + WINDOW_MS).count();
        assert!(n <= MAX_PER_WINDOW, "{n} frames in 20 s from {a}");
    }
    assert!(times.len() > 100);
}

#[test]
fn a_refusal_is_kept_logged_and_moves_the_card_to_our_pid() {
    let mut core = Core::new(vec![]);
    core.waiting.insert("lastshot-1".into(), (4242, "set"));
    core.read_replies(vec![r#"{"cmd":"SET_ACTIVITY","evt":"ERROR","nonce":"lastshot-1","data":{"code":4000,"message":"child \"activity\" fails"}}"#.into()]);
    assert_eq!(core.refused, "child \"activity\" fails");
    assert_eq!(core.refused_pid, Some(4242));
    assert!(core.echoes[0].starts_with("ECHO set evt \"ERROR\" data {"), "{:?}", core.echoes);
    // Other replies (READY, a ping answer) change nothing.
    core.read_replies(vec![r#"{"cmd":"DISPATCH","evt":"READY"}"#.into()]);
    assert!(!core.refused.is_empty());
    core.waiting.insert("lastshot-2".into(), (OWN, "set"));
    core.read_replies(vec![r#"{"cmd":"SET_ACTIVITY","evt":null,"nonce":"lastshot-2","data":{"name":"Valorant","details":"Clipping with Lastshot","type":0}}"#.into()]);
    assert!(core.refused.is_empty());
    assert!(core.echoes[1].starts_with("ECHO set evt null name \"Valorant\" type 0 details \"Clipping with Lastshot\""), "{:?}", core.echoes);
    assert!(core.waiting.is_empty());
}

#[test]
fn a_missing_discord_is_quiet_and_retried_within_5_s() {
    let mut core = Core::new(vec![r"\\.\pipe\lastshot-no-such-pipe".into()]);
    core.tick(&raw(view(true, None, true), Some(game(4242, false))), Clock { ms: 0, unix: T0 });
    assert!(!core.connected());
    assert!(core.next_try_ms + 1000 <= 5000, "joined within 5 s of Discord starting (T11)");
    // Settings still says what friends would see.
    let s = &core.status;
    assert_eq!((s.details.as_str(), s.card.as_str(), s.icon.as_str()), (discord_card::CLIPPING, "ours", "https://cdn.example.invalid/valorant.png"));
    assert!(s.enabled && !s.connected && s.game_icon && s.started_unix == T0);
    assert_eq!(s.own_card, Value::Bool(false));
    // A game with its own card: no words, no icon, and why (R10, I4).
    core.tick(&raw(view(true, None, true), Some(game(4242, true))), Clock { ms: 1000, unix: T0 + 30 });
    let s = &core.status;
    assert_eq!((s.details.as_str(), s.icon.as_str(), s.card.as_str()), ("", "", "none"));
    assert!(s.own_card.as_str().is_some_and(|w| !w.is_empty()), "{:?}", s.own_card);
    // Serialized for Settings with the names D reads.
    let j = serde_json::to_value(s).unwrap();
    for k in ["ownCard", "startedUnix", "why", "card", "gameName", "gameExe", "gameIcon"] {
        assert!(j.get(k).is_some(), "{k}");
    }
    // Off: all of it gone.
    let mut r = raw(view(true, None, true), Some(game(4242, false)));
    r.view.enabled = false;
    core.tick(&r, Clock { ms: 2000, unix: T0 });
    assert_eq!(core.status, Status::default());
}

#[test]
fn echo_lines_say_what_discord_kept() {
    let r = json!({"cmd":"SET_ACTIVITY","evt":null,"data":{"name":"Aiming.Pro","type":0,"details":"Clipping with Lastshot","assets":{"large_text":"Aiming.Pro","small_text":"Lastshot"},"timestamps":{"start":5}}});
    assert_eq!(
        echo_line("set", &r, "x"),
        "ECHO set evt null name \"Aiming.Pro\" type 0 details \"Clipping with Lastshot\" state null large_text \"Aiming.Pro\" small_text \"Lastshot\" start 5 buttons null x"
    );
    assert_eq!(echo_line("clear", &json!({"evt":null,"data":null}), "y"), "ECHO clear evt null data null y");
}

// ------------------------------------------------ a fake Discord pipe

#[cfg(windows)]
pub(crate) mod fake {
    use super::*;
    use std::os::windows::io::FromRawHandle;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Arc;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
    use windows::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT};

    /// A Discord on a named pipe: READY (or a refusal when `ready` is
    /// false, like a pipe that is not Discord), a ping, and an echo of
    /// every SET_ACTIVITY the way Discord answers it. `kick` drops the
    /// connection and stays away `down_ms` (Discord restarting).
    pub struct FakeDiscord {
        pub name: String,
        pub frames: Receiver<(u32, Value)>,
        kick: Arc<AtomicBool>,
        stop: Arc<AtomicBool>,
        pub refuse_pid: Arc<AtomicU32>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl FakeDiscord {
        pub fn start(tag: &str, ready: bool, down_ms: u64) -> Self {
            let name = format!(r"\\.\pipe\lastshot-fake-discord-{tag}-{}", std::process::id());
            let (tx, frames) = mpsc::channel();
            let (kick, stop, refuse_pid) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)), Arc::new(AtomicU32::new(0)));
            let (k, s, rp, n) = (kick.clone(), stop.clone(), refuse_pid.clone(), name.clone());
            let (up_tx, up) = mpsc::channel::<()>();
            let thread = std::thread::spawn(move || {
                let wide: Vec<u16> = n.encode_utf16().chain(std::iter::once(0)).collect();
                while !s.load(Ordering::SeqCst) {
                    let h = unsafe { CreateNamedPipeW(PCWSTR(wide.as_ptr()), PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, 8192, 8192, 0, None) };
                    assert!(!h.is_invalid());
                    let _ = up_tx.send(());
                    unsafe {
                        let _ = ConnectNamedPipe(h, None);
                    }
                    let mut f = unsafe { std::fs::File::from_raw_handle(h.0 as _) };
                    if !s.load(Ordering::SeqCst) {
                        serve(&mut f, ready, &tx, &k, &s, &rp);
                    }
                    unsafe {
                        let _ = DisconnectNamedPipe(h);
                    }
                    drop(f);
                    if k.swap(false, Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(down_ms));
                    }
                }
            });
            // The pipe exists before the test opens it.
            let _ = up.recv_timeout(Duration::from_secs(5));
            FakeDiscord { name, frames, kick, stop, refuse_pid, thread: Some(thread) }
        }

        pub fn kick(&self) {
            self.kick.store(true, Ordering::SeqCst);
        }
    }

    impl Drop for FakeDiscord {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            // Wakes a server waiting for a client.
            let _ = pipe::open(&self.name);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    fn serve(f: &mut std::fs::File, ready: bool, tx: &Sender<(u32, Value)>, kick: &AtomicBool, stop: &AtomicBool, refuse_pid: &AtomicU32) {
        let mut buf = Vec::new();
        let mut hello = false;
        while !kick.load(Ordering::SeqCst) && !stop.load(Ordering::SeqCst) {
            let Ok(n) = pipe::available(f) else { return };
            if n > 0 {
                let mut chunk = vec![0u8; n.min(8192)];
                match f.read(&mut chunk) {
                    Ok(got) if got > 0 => buf.extend_from_slice(&chunk[..got]),
                    _ => return,
                }
            }
            match decode_frame(&mut buf) {
                Decoded::Frame(op, body) => {
                    let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    let _ = tx.send((op, v.clone()));
                    let reply = if !hello {
                        hello = true;
                        if !ready {
                            let _ = f.write_all(&encode_frame(OP_CLOSE, r#"{"code":4000,"message":"not Discord"}"#));
                            return;
                        }
                        let mut r = encode_frame(OP_FRAME, r#"{"cmd":"DISPATCH","evt":"READY","data":{"v":1}}"#);
                        r.extend(encode_frame(OP_PING, r#"{"n":1}"#));
                        r
                    } else if op == OP_FRAME && v["cmd"] == "SET_ACTIVITY" {
                        let pid = v["args"]["pid"].as_u64().unwrap_or(0) as u32;
                        let refused = pid != 0 && pid == refuse_pid.load(Ordering::SeqCst) && !v["args"]["activity"].is_null();
                        let r = if refused {
                            json!({ "cmd": "SET_ACTIVITY", "evt": "ERROR", "data": { "code": 4000, "message": "pid refused" }, "nonce": v["nonce"] })
                        } else {
                            json!({ "cmd": "SET_ACTIVITY", "evt": null, "data": v["args"]["activity"], "nonce": v["nonce"] })
                        };
                        encode_frame(OP_FRAME, &r.to_string())
                    } else {
                        Vec::new()
                    };
                    if !reply.is_empty() && f.write_all(&reply).is_err() {
                        return;
                    }
                }
                Decoded::Bad => return,
                Decoded::NeedMore => std::thread::sleep(Duration::from_millis(5)),
            }
        }
    }
}

/// Ticks a Core on the clock the test drives; collects the SET_ACTIVITY
/// frames a fake Discord got, with the tick they went out on.
#[cfg(windows)]
struct Drive<'a> {
    core: Core,
    ms: u64,
    fake: &'a fake::FakeDiscord,
    sets: Vec<(u64, u32, Value)>,
    pongs: usize,
}

#[cfg(windows)]
impl Drive<'_> {
    /// One tick; returns the SET_ACTIVITY frames (pid, activity) it sent.
    fn tick(&mut self, r: &Raw, real_ms: u64) -> Vec<(u32, Value)> {
        self.core.tick(r, Clock { ms: self.ms, unix: T0 + self.ms / 1000 });
        std::thread::sleep(Duration::from_millis(real_ms));
        let mut got = Vec::new();
        while let Ok((op, v)) = self.fake.frames.recv_timeout(Duration::from_millis(30)) {
            if op == OP_PONG {
                self.pongs += 1;
            }
            if v["cmd"] == "SET_ACTIVITY" {
                let pid = v["args"]["pid"].as_u64().unwrap_or(0) as u32;
                self.sets.push((self.ms, pid, v["args"]["activity"].clone()));
                got.push((pid, v["args"]["activity"].clone()));
            }
        }
        self.ms += 1000;
        got
    }
}

/// The whole lifecycle on a fake Discord, on every gate (I2, T5, T11,
/// T23-T25): pipe 0 not Discord, pipe 1 READY; no game: nothing; a game:
/// set under its pid that tick, again at 5 s and 20 s; replay off: clear;
/// replay on: set with the game's start; button off: none; own-card game:
/// nothing; quit: cleared that tick; Discord restarted: joined in 5 s and
/// the card set again; the game's pid refused: our own pid.
#[cfg(windows)]
#[test]
fn lifecycle_on_a_fake_discord() {
    let dead = fake::FakeDiscord::start("dead", false, 0);
    let live = fake::FakeDiscord::start("live", true, 1500);
    let mut core = Core::new(vec![dead.name.clone(), live.name.clone()]);
    core.tweaks = Tweaks::default();
    let own = core.own_pid;
    let mut d = Drive { core, ms: 0, fake: &live, sets: Vec::new(), pongs: 0 };
    let playing = raw(view(true, None, true), Some(game(4242, false)));

    // No game: connected (pipe 1, after pipe 0 said it is not Discord), nothing sent (T2).
    assert!(d.tick(&raw(view(true, None, true), None), 50).is_empty());
    assert!(d.core.connected(), "pipe 0 is not Discord: pipe 1 is tried (I1, R7)");
    assert!(dead.frames.try_recv().is_ok(), "pipe 0 was tried first");
    // The game appears: our card under its pid, that tick (T5a, T5b, T3).
    let got = d.tick(&playing, 50);
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!((got[0].0, got[0].1["name"].as_str(), got[0].1["details"].as_str()), (4242, Some("Valorant"), Some(discord_card::CLIPPING)));
    assert_eq!(got[0].1["buttons"][0]["label"], discord_card::BUTTON_LABEL, "button on: one (T23)");
    let first = d.ms - 1000;
    // Again at 5 s and at 20 s (T5c).
    for _ in 0..21 {
        d.tick(&playing, 5);
    }
    let agains: Vec<u64> = d.sets.iter().skip(1).map(|s| s.0 - first).collect();
    assert_eq!(agains, [5000, 20_000]);
    assert!(d.pongs >= 1, "Discord's ping answered");
    // Replay off: cleared (T24).
    let off = raw(view(false, None, true), Some(game(4242, false)));
    assert_eq!(d.tick(&off, 50), [(4242, Value::Null)]);
    assert_eq!(d.core.status.card, "off");
    // Replay on mid-game: the card in one tick, timer from the game's start (T24).
    let got = d.tick(&playing, 50);
    assert_eq!((got.len(), got[0].1["timestamps"]["start"].as_u64()), (1, Some(T0)));
    // The button off: the card again without it, after the gap (T23).
    let no_button = raw(view(true, None, false), Some(game(4242, false)));
    let mut got = Vec::new();
    for _ in 0..4 {
        got.extend(d.tick(&no_button, 5));
    }
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].1.get("buttons").is_none(), "button off: none (T23)");
    // A game with its own card: ours cleared, nothing for it (T31).
    assert_eq!(d.tick(&raw(view(true, None, false), Some(game(5151, true))), 50), [(4242, Value::Null)]);
    assert!(d.tick(&raw(view(true, None, false), Some(game(5151, true))), 5).is_empty());
    assert_eq!(d.core.status.card, "none");
    // Our game again: set when Discord's window has room, then it quits: cleared that tick (T11).
    let mut waited = 0;
    while d.tick(&no_button, 5).is_empty() {
        waited += 1;
        assert!(waited < 25, "set within Discord's window");
    }
    assert_eq!(d.tick(&raw(view(true, None, false), None), 50), [(4242, Value::Null)], "cleared within 3 s of the quit");
    // Discord restarted: joined again within 5 s and the card set at once.
    let mut waited = 0;
    while d.tick(&no_button, 5).is_empty() {
        waited += 1;
        assert!(waited < 25, "set within Discord's window");
    }
    live.kick();
    let lost_at = d.ms;
    let mut joined = None;
    for _ in 0..8 {
        d.tick(&no_button, 1000);
        if d.core.connected() && d.core.log_state == Some(true) && d.ms - 1000 > lost_at {
            joined = Some(d.ms - 1000 - lost_at);
            break;
        }
    }
    let after = joined.expect("joined again after Discord restarted");
    assert!(after <= 5000, "joined in {after} ms (T11)");
    let mut waited = 0;
    while !d.sets.last().is_some_and(|s| s.1 == 4242 && !s.2.is_null()) || d.sets.last().unwrap().0 < lost_at {
        d.tick(&no_button, 5);
        waited += 1;
        assert!(waited < 25, "the card set again after the restart");
    }
    // Discord turns the game's pid down: the card moves to Lastshot's pid.
    live.refuse_pid.store(4242, Ordering::SeqCst);
    live.kick();
    let mut moved = false;
    for _ in 0..30 {
        let got = d.tick(&no_button, 300);
        if got.iter().any(|(p, a)| *p == own && a["name"] == "Valorant") {
            moved = true;
            break;
        }
    }
    assert!(moved, "{:?}", d.sets.iter().rev().take(4).collect::<Vec<_>>());
    d.tick(&no_button, 50);
    assert_eq!(d.core.status.refused, "", "accepted under our pid");
    // Never more than 5 frames in 20 s (R2).
    let times: Vec<u64> = d.sets.iter().map(|s| s.0).collect();
    for (i, &a) in times.iter().enumerate() {
        assert!(times[i..].iter().take_while(|&&b| b < a + WINDOW_MS).count() <= MAX_PER_WINDOW, "{times:?}");
    }
    // One ECHO per frame (T25); kept for the card's proof when asked.
    let echoes = d.core.echoes.clone();
    assert!(echoes.iter().any(|l| l.starts_with("ECHO set evt null name \"Valorant\"")), "{echoes:?}");
    assert!(echoes.iter().filter(|l| l.starts_with("ECHO again evt null")).count() >= 2, "{echoes:?}");
    assert!(echoes.iter().any(|l| l.starts_with("ECHO clear evt null data null (pid 4242)")), "{echoes:?}");
    assert!(echoes.iter().any(|l| l.starts_with("ECHO set evt \"ERROR\"")), "{echoes:?}");
    if let Ok(out) = std::env::var("LASTSHOT_ECHO_OUT") {
        let _ = std::fs::write(out, echoes.join("\n") + "\n");
    }
    // Off: cleared and closed.
    let mut r = no_button.clone();
    r.view.enabled = false;
    d.tick(&r, 50);
    assert!(!d.core.connected());
    assert!(d.sets.last().unwrap().2.is_null());
}

use std::sync::atomic::Ordering;

/// Discord queues past its limit and keeps only the newest frame: the
/// skipped ones never get a reply. pc1 2026-12-04 16:57: two "again"
/// frames went unanswered after earlier probe phases used the window.
#[test]
fn a_frame_discord_dropped_is_said() {
    let mut core = Core::new(Vec::new());
    core.waiting.insert("lastshot-2".into(), (42, "again"));
    core.waiting.insert("lastshot-3".into(), (42, "again"));
    core.waiting.insert("lastshot-4".into(), (42, "clear"));
    let reply = json!({ "cmd": "SET_ACTIVITY", "evt": null, "data": null, "nonce": "lastshot-4" }).to_string();
    core.read_replies(vec![reply]);
    assert!(core.waiting.is_empty(), "{:?}", core.waiting);
    assert_eq!(core.echoes.len(), 3, "{:?}", core.echoes);
    assert!(core.echoes[0].starts_with("ECHO again dropped by Discord (pid 42)"), "{:?}", core.echoes);
    assert!(core.echoes[1].starts_with("ECHO again dropped by Discord (pid 42)"), "{:?}", core.echoes);
    assert!(core.echoes[2].starts_with("ECHO clear evt null"), "{:?}", core.echoes);
    // A reply that is not ours drops nothing.
    core.waiting.insert("lastshot-9".into(), (42, "set"));
    core.read_replies(vec![json!({ "cmd": "SET_ACTIVITY", "evt": null, "nonce": "other-1" }).to_string()]);
    assert!(core.waiting.contains_key("lastshot-9"));
    assert_eq!(nonce_seq("lastshot-12"), Some(12));
    assert_eq!(nonce_seq("x-12"), None);
}

/// The same lifecycle on Discord's real pipes (pc1; called by
/// `discord_card::echo::discord_echo_live`): a stand-in plays the game
/// until `quit`, ticks are real seconds; returns the ECHO lines.
#[cfg(windows)]
pub(crate) fn live_lifecycle(name: &str, pid: u32, started_unix: u64, icon: Option<&str>, mut quit: impl FnMut() -> bool) -> Vec<String> {
    let mut core = Core::new(pipe::default_paths());
    let began = std::time::Instant::now();
    let g = GameNow { name: name.into(), pid, exe: "stand-in.exe".into(), started_unix, icon: icon.map(String::from), ..Default::default() };
    let mut gone_ticks = 0;
    while gone_ticks < 4 && began.elapsed() < Duration::from_secs(90) {
        let alive = !quit();
        if !alive {
            gone_ticks += 1;
        }
        let r = raw(view(true, None, false), alive.then(|| g.clone()));
        core.tick(&r, Clock { ms: began.elapsed().as_millis() as u64, unix: unix_now() });
        std::thread::sleep(Duration::from_millis(1000));
    }
    let mut lines = core.echoes.clone();
    core.shut(began.elapsed().as_millis() as u64);
    if !core.status.connected && lines.is_empty() {
        lines.push("ECHO no-discord: no discord-ipc pipe said READY".into());
        return lines;
    }
    // The phases after LIFECYCLE, on the same Discord (C21): each starts
    // on an empty window (Discord keeps 5 frames per 20 s per app, R28).
    std::thread::sleep(Duration::from_secs(21));
    live_switch(icon);
    std::thread::sleep(Duration::from_secs(21));
    live_idle_away(icon);
    println!("STREAM discord::streaming() = {} (apps capturing the screen now: {:?}); start a Go Live in Discord and run again to see it true (T71)", streaming(), reg::capturing_apps());
    lines
}

/// A hidden stand-in process that lives about `secs` seconds.
#[cfg(windows)]
fn stand_in(secs: u32) -> std::process::Child {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("ping.exe")
        .args(["-n", &secs.to_string(), "127.0.0.1"])
        .stdout(std::process::Stdio::null())
        .creation_flags(0x0800_0000)
        .spawn()
        .unwrap()
}

/// When a process started, from Windows (the timer Discord shows).
#[cfg(windows)]
fn proc_started(pid: u32) -> u64 {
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
        ((((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64) / 10_000_000).saturating_sub(11_644_473_600)
    }
}

/// One live phase: `at(ms)` says the Raw at each moment and whether Retry
/// is pressed; ticks every 250 ms (as `run` looks at the front window).
/// Returns (ms since the phase began, echo line); prints each as
/// `<PHASE> +<ms> ms <line>` and a LOOK line at every change (eyes, I13).
#[cfg(windows)]
fn live_phase(phase: &str, total_ms: u64, mut at: impl FnMut(u64) -> (Raw, bool, Option<&'static str>)) -> Vec<(u64, String)> {
    let mut core = Core::new(pipe::default_paths());
    let began = std::time::Instant::now();
    let mut seen = 0;
    let mut out = Vec::new();
    let mut last_look: Option<&str> = None;
    loop {
        let ms = began.elapsed().as_millis() as u64;
        let (r, retry, look) = at(ms.min(total_ms));
        if look.is_some() && look != last_look {
            println!("{phase} LOOK +{ms} ms: {}", look.unwrap_or(""));
            last_look = look;
        }
        if retry {
            core.retry();
        }
        core.tick(&r, Clock { ms, unix: unix_now() });
        for l in &core.echoes[seen..] {
            println!("{phase} +{ms} ms {l}");
            out.push((ms, l.clone()));
        }
        seen = core.echoes.len();
        if ms >= total_ms {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    core.shut(began.elapsed().as_millis() as u64);
    assert!(!out.iter().any(|(_, l)| l.contains("dropped by Discord")), "{phase}: Discord dropped a frame: {out:?}");
    out
}

/// The first echo of `kind` for `name` after `from` ms, and when.
fn echo_after<'a>(out: &'a [(u64, String)], from: u64, kind: &str, name: &str) -> Option<&'a (u64, String)> {
    let head = format!("ECHO {kind} evt null name \"{name}\"");
    out.iter().find(|(ms, l)| *ms >= from && l.starts_with(&head))
}

/// SWITCH (T50, T55, T61, T40, R16): Aiming.Pro, Roblox, Aiming.Pro, each
/// switch one frame under the new game's pid, never a clear first; Discord
/// has it within 1 s of the switch; each frame carries its own game's
/// start (the timer is kept); Retry sends the card again; no game: one clear.
#[cfg(windows)]
fn live_switch(icon: Option<&str>) {
    let mut a = stand_in(30);
    // B starts 2 s later, so its start differs from A's (the timer check).
    std::thread::sleep(Duration::from_secs(2));
    let mut b = stand_in(30);
    let ga = GameNow { name: "Aiming.Pro".into(), pid: a.id(), exe: "aimingpro.exe".into(), started_unix: proc_started(a.id()), icon: icon.map(String::from), ..Default::default() };
    let gb = GameNow { name: "Roblox".into(), pid: b.id(), exe: "robloxplayerbeta.exe".into(), started_unix: proc_started(b.id()), icon: icon.map(String::from), ..Default::default() };
    println!("SWITCH stand-ins: Aiming.Pro pid {} start {}, Roblox pid {} start {}", ga.pid, ga.started_unix, gb.pid, gb.started_unix);
    let mut retried = false;
    let out = live_phase("SWITCH", 14_000, |ms| {
        let (g, look) = match ms {
            0..=2_999 => (Some(&ga), "one Lastshot card: Aiming.Pro, Clipping with Lastshot, the timer from Aiming.Pro's start"),
            3_000..=5_999 => (Some(&gb), "the same one card now says Roblox (no blank, no second Lastshot card for Aiming.Pro)"),
            6_000..=11_999 => (Some(&ga), "Aiming.Pro again, its timer where it was (not reset); one card only"),
            _ => (None, "no Lastshot card"),
        };
        let retry = ms >= 7_000 && !retried;
        retried |= retry;
        (raw(view(true, None, false), g.cloned()), retry, Some(look))
    });
    let _ = (a.kill(), b.kill(), a.wait(), b.wait());
    // Discord echoes the start in ms (pc1 64ee202: "start 1796397212000"), our frame sends seconds.
    let has_start = |l: &str, g: &GameNow| g.started_unix > 0 && (l.contains(&format!(" start {} ", g.started_unix)) || l.contains(&format!(" start {}000 ", g.started_unix)));
    let set = echo_after(&out, 0, "set", "Aiming.Pro").expect("SWITCH: Discord took no card for Aiming.Pro");
    assert!(has_start(&set.1, &ga), "SWITCH: the first card has not Aiming.Pro's start: {set:?}");
    let to_b = echo_after(&out, 3_000, "switch", "Roblox").expect("SWITCH: no switch frame to Roblox");
    assert!(to_b.0 < 3_000 + 1_000, "SWITCH: Roblox reached Discord {} ms after the switch (1 s at most)", to_b.0 - 3_000);
    assert!(has_start(&to_b.1, &gb), "SWITCH: the Roblox frame has not Roblox's start: {to_b:?}");
    let back = echo_after(&out, 6_000, "switch", "Aiming.Pro").expect("SWITCH: no switch frame back to Aiming.Pro");
    assert!(back.0 < 6_000 + 1_000, "SWITCH: Aiming.Pro came back {} ms after the switch (1 s at most)", back.0 - 6_000);
    assert!(has_start(&back.1, &ga), "SWITCH: back on Aiming.Pro the timer changed (R31): {back:?}");
    assert!(echo_after(&out, 7_000, "update", "Aiming.Pro").is_some_and(|e| has_start(&e.1, &ga)), "SWITCH: Retry sent nothing again (T40): {out:?}");
    assert!(!out.iter().any(|(ms, l)| *ms < 12_000 && l.starts_with("ECHO clear")), "SWITCH: a clear while a game was shown (F22): {out:?}");
    let clear = out.iter().find(|(ms, l)| *ms >= 12_000 && l.starts_with("ECHO clear evt null")).expect("SWITCH: no clear when no game runs");
    assert!(clear.0 < 12_000 + 1_000, "SWITCH: the clear came {} ms after the game went", clear.0 - 12_000);
    for (what, e) in [("to Roblox", to_b), ("back to Aiming.Pro", back)] {
        println!("SWITCH {what}: Discord had it {} ms after the switch", e.0 - if what == "to Roblox" { 3_000 } else { 6_000 });
    }
}

/// IDLE and AWAY (T51, T69): "Also show Lastshot when no game runs" on:
/// the idle card; off: one clear; a game: its card; no input for the away
/// minutes: the same card says Away; the game gone: one clear.
#[cfg(windows)]
fn live_idle_away(icon: Option<&str>) {
    let mut a = stand_in(20);
    let ga = GameNow { name: "Aiming.Pro".into(), pid: a.id(), exe: "aimingpro.exe".into(), started_unix: proc_started(a.id()), icon: icon.map(String::from), ..Default::default() };
    let out = live_phase("IDLE", 12_500, |ms| {
        let mut r = raw(view(true, None, false), None);
        let look = match ms {
            0..=2_999 => {
                r.show_idle = true;
                "no game, Also show Lastshot when no game runs on: Lastshot's own card"
            }
            3_000..=3_999 => "the switch turned off: no Lastshot card",
            4_000..=7_999 => {
                r.game = Some(ga.clone());
                "Aiming.Pro, Clipping with Lastshot"
            }
            8_000..=10_999 => {
                r.game = Some(ga.clone());
                r.away = true;
                "Aiming.Pro, the second line says Away (no input for the away minutes)"
            }
            _ => "no Lastshot card",
        };
        (r, false, Some(look))
    });
    let _ = (a.kill(), a.wait());
    let idle = out.iter().find(|(ms, l)| *ms < 3_000 && l.starts_with("ECHO set evt null name ")).expect("IDLE: Discord took no idle card");
    let off = out.iter().find(|(ms, l)| *ms >= 3_000 && l.starts_with("ECHO clear evt null")).expect("IDLE: the idle card was not cleared");
    assert!(off.0 < 4_000, "IDLE: the clear came {} ms after the switch went off", off.0 - 3_000);
    echo_after(&out, 4_000, "set", "Aiming.Pro").expect("AWAY: no card for the game");
    let away = echo_after(&out, 8_000, "update", "Aiming.Pro").expect("AWAY: the card did not change for Away");
    assert!(away.1.contains(&format!("state \"{AWAY}\"")), "AWAY: the second line is not Away: {away:?}");
    assert!(out.iter().any(|(ms, l)| *ms >= 11_000 && l.starts_with("ECHO clear evt null")), "AWAY: no clear when the game went: {out:?}");
    println!("IDLE idle card {}; cleared {} ms after the switch went off; AWAY {}", idle.1, off.0 - 3_000, away.1);
}

/// WHO COUNTS (T65, F30): every process the detector calls a game right
/// now, and the verdict on the ones that must never be one (Intel LMS,
/// svchost, NVIDIA's). No Discord needed: runs on any PC, and the probe's
/// filter (`--ignored discord_echo_live`) runs it with the rest. The
/// automatic rules only: the user's own lists win by design (T63).
#[cfg(windows)]
#[test]
#[ignore]
fn discord_echo_live_who_counts() {
    let lists = game_detect::Lists::default();
    let mut d = game_detect::Detector::new(game_detect::Live);
    let now = d.tick(&lists);
    d.tick(&lists);
    let all = d.explain();
    let never = |exe: &str| {
        let e = exe.to_ascii_lowercase();
        e == "lms.exe" || e == "svchost.exe" || e.starts_with("nv")
    };
    let mut bad = Vec::new();
    // One line per exe that must never count: how many run, and every verdict.
    let mut nevers: std::collections::BTreeMap<String, (usize, std::collections::BTreeSet<String>)> = Default::default();
    for (pid, exe, why) in &all {
        if why.is_game() {
            println!("WHO COUNTS game: {exe} (pid {pid}): {}", why.words());
        }
        if never(exe) {
            let e = nevers.entry(exe.clone()).or_default();
            e.0 += 1;
            e.1.insert(format!("{}{}", if why.is_game() { "GAME: " } else { "" }, why.words()));
            if why.is_game() {
                bad.push(format!("{exe} (pid {pid})"));
            }
        }
    }
    for (exe, (n, whys)) in &nevers {
        println!("WHO COUNTS never: {exe} x{n}: {}", whys.iter().cloned().collect::<Vec<_>>().join("; "));
    }
    if !all.iter().any(|x| x.1.eq_ignore_ascii_case("lms.exe")) {
        println!("WHO COUNTS never: LMS.exe is not running on this PC");
    }
    println!("WHO COUNTS {} processes, {} games, the card's game now: {:?}", all.len(), all.iter().filter(|x| x.2.is_game()).count(), now.as_ref().map(|g| &g.name));
    assert!(bad.is_empty(), "WHO COUNTS: judged a game: {bad:?}");
}

/// Sound from another app (a video, music) means the user is there; the game's
/// own sound, Discord's, a muted or silent session, and a capture one do not.
#[test]
fn another_apps_sound_counts_as_being_there() {
    use crate::audio_guard::win::Session;
    let s = |exe: &str, render: bool, active: bool, mute: bool, peak: f32| Session { pid: 1, exe: exe.into(), device_id: String::new(), render, active, volume: 1.0, mute, peak };
    assert!(heard(&[s("chrome.exe", true, true, false, 0.2)], Some("game.exe")), "a video in a window");
    assert!(!heard(&[], Some("game.exe")));
    assert!(!heard(&[s("game.exe", true, true, false, 0.9)], Some("GAME.exe")), "the game's own music");
    assert!(!heard(&[s("Discord.exe", true, true, false, 0.9)], None), "a voice channel");
    assert!(!heard(&[s("chrome.exe", true, true, true, 0.9)], None), "muted");
    assert!(!heard(&[s("chrome.exe", true, true, false, 0.001)], None), "silence");
    assert!(!heard(&[s("chrome.exe", true, false, false, 0.5)], None), "not active");
    assert!(!heard(&[s("obs64.exe", false, true, false, 0.5)], None), "a microphone");
}
