//! Lastshot — instant replay and snipping tool for Windows.
//! Based on ClipFlow by jaimitus and drexjgobgt (MIT).
//!
//! Tauri v2 application setup: tray icon, global shortcuts, the stats
//! heartbeat and the IPC surface.

pub mod actions;
pub mod appname;
mod discord;
pub mod discord_card;
mod discord_send;
mod discord_icons;
mod area_frame;
mod floating;
mod countdown_overlay;
pub mod save_card;
pub mod marks;
pub mod notes;
pub mod textfile;
mod storage_watch;
pub mod game_app;
pub mod game_detect;
mod game_names;
mod browser_keys;
pub mod audio_guard;
pub mod background;
pub mod bg_work;
pub mod busy;
pub mod audio_routing;
pub mod audio_self;
// Lastshot Pro: virtual audio cables (the `pro-cables` feature).
#[cfg(feature = "pro-cables")]
pub mod cables;
pub mod cli;
pub mod clipmeta;
pub mod files;
pub mod fresh;
pub mod fs_thumb;
pub mod commands;
pub mod editor;
pub mod editor_media;
pub mod quick_edit;
pub mod wave_stream;
pub mod errors;
pub mod explorer_fs;
pub mod fs_search;
pub mod pc_live;
pub mod ext;
pub mod focus;
pub mod foreground;
pub mod frames;
mod frame_quiet;
pub mod hub_input;
#[cfg(test)]
mod bench_util;
pub mod hub_cursor;
pub mod hotkey_guard;
#[cfg(feature = "pro-board")]
pub mod pro_board;
// Extension seam (the `pro` feature): an optional module with
// `init`, `handles`, `invoke_handler` and `shutdown`. Not in the free build.
#[cfg(feature = "pro")]
mod pro;
pub mod guard;
pub mod hotkeys;
pub mod keytable;
pub mod last_saved;
pub mod open_safe;
pub mod library_feed;
pub mod live_view;
pub mod library_ops;
pub mod logs;
pub mod perf;
pub mod media;
pub mod paths;
pub mod power;
pub mod recording;
pub mod settings;
pub mod shell;
pub mod share;
mod save_as;
mod markup_store;
pub mod snip;
mod ocr;
mod screen_probe;
mod snip_scroll;
pub mod snip_geo;
pub mod snip_name;
pub mod present;
pub mod projects;
pub mod startup;
pub mod ui_guard;
pub mod updater;
pub mod assoc;
pub mod about;
pub mod viewer_io;
pub mod media_server;
mod media_facts;
mod file_id;
pub mod tray_recent;
pub mod tray_sound;
pub mod toast;
mod warm;
mod webmem;

use std::sync::Arc;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_global_shortcut::ShortcutState;

use commands::{AppState, EVT_STATS};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The crash watchdog is this exe started with --watchdog: no WebView.
    if startup::run_watchdog_if_asked() {
        return;
    }
    // Updates: the helper run (`--update-apply`), the roll back of a
    // version that never started, an update left for this start.
    if updater::early() {
        return;
    }
    // Start fresh / restore (`--reset`, `--restore`): before anything opens
    // Lastshot's folders. The start then goes on as usual.
    fresh::run_if_asked();
    // Portable mode keeps the window's browser data next to the exe too.
    paths::apply_portable_env();
    // One log file per start, the newest 10 kept (Settings › App › Log).
    logs::init();
    fresh::log_result();

    let mut builder = tauri::Builder::default();
    // Automated tests set LASTSHOT_TEST_INSTANCE so a test copy runs on its
    // own instead of handing over to (and focusing) the user's running app.
    if std::env::var_os("LASTSHOT_TEST_INSTANCE").is_none() {
        builder = builder
        // Single instance: one buffer, one encoder session, one DXGI duplicator.
        // A second launch focuses the existing window instead of fighting over
        // the output (Desktop Duplication only allows one duplicator per output,
        // so instance #2 used to fail with a confusing capture error).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A start by Windows (sign-in, restart) while Lastshot already
            // runs: nothing to do, and never pop the window up.
            if argv.iter().any(|a| a == startup::ARG_AUTOSTART) {
                return;
            }
            // `Lastshot.exe --reset` while Lastshot runs: it starts itself
            // again to do it (its folders are in use until it quits).
            if fresh::asked(&argv) {
                if let Err(e) = fresh::hand_over(app, &argv) {
                    log::warn!("[lastshot] {e}");
                }
                return;
            }
            if let Some(address) = files::address_arg(&argv) {
                files::request_open_outside(app, address);
                return;
            }
            // `Lastshot.exe --save-replay` (Stream Deck, scripts): act, and
            // don't pop the window up unless asked to.
            let flags = cli::parse(&argv);
            for a in &flags.actions {
                cli::run(app, *a);
            }
            if !flags.quiet_start() {
                // Started again by the user (Start menu, a shortcut): their
                // own ask, so it opens now, off the game's screen if it can.
                startup::show_main_asked(app);
            }
        }));
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // Optional "launch at Windows sign-in". Kept entirely native (Rust
        // calls only), so no extra JS surface or capability is needed.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![startup::ARG_AUTOSTART]),
        ))
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                // Never inline: the plugin holds its lock while this runs.
                .with_handler(|app, shortcut, event| {
                    hotkeys::dispatch(app, shortcut, event.state());
                })
                .build(),
        )
        // Second instance ⇒ just surface the existing window; Lastshot is a
        // single-instance app by design (one buffer, one encoder session).
        .manage(AppState::new())
        // Real paths for files dropped into any window (the Clips explorer).
        .on_page_load(|webview, payload| {
            // The UI watchdog: a dead renderer reloads; a new page must beat soon.
            ui_guard::attach(webview);
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                ui_guard::page_loading(webview.label());
            }
            explorer_fs::attach_drop_paths(webview);
            // No browser keys (reload, find, print, zoom, devtools, back…)
            // and no browser menus in any Lastshot window.
            browser_keys::lock_down(webview);
        })
        .setup(|app| {
            let handle = app.handle().clone();
            // Before any window: was the last run clean, which tabs stay unloaded (ui_guard.rs).
            ui_guard::start_up();
            ui_guard::spawn(handle.clone());
            // Started by Windows (or quietly by a flag): only the tray. The
            // window (WebView) is made when it is opened.
            // A file opened from Explorer shows only the viewer: no main window
            // (and no welcome) in front of what the user wanted to see.
            let file_launch = files::address_arg(&std::env::args().collect::<Vec<_>>()).is_some_and(|a| files::is_viewable(&a));
            if !startup::is_autostart() && !cli::own().quiet_start() && !file_launch {
                startup::ensure_main(&handle, true);
            }
            // Game-aware work that needs no window (auto profiles, auto-save
            // on exit, privacy pause, ECO), and the jobs a closing window
            // must wait for.
            background::sync(&handle);
            startup::watch_jobs(&handle);
            startup::register_restart();
            toast::register_identity(&handle);
            {
                let (on, verb) = {
                    let st = handle.state::<AppState>();
                    let s = st.settings.read();
                    (s.register_file_types, s.explorer_open_with)
                };
                std::thread::spawn(move || assoc::refresh_if_moved(on, verb));
            }
            startup::record_start();
            clipmeta::announce(&handle);
            guard::start(&handle);
            startup::spawn_watchdog();
            // A new version's heartbeat (the update helper waits for it) and tidying.
            updater::on_setup();

            // Old "Shrink & copy" files from previous sessions.
            std::thread::spawn(paths::cleanup_share_temp);
            // Empty outputs a crash left (own name pattern only): to the Recycle Bin.
            {
                let dirs = vec![handle.state::<commands::AppState>().output_dir(), paths::share_temp_dir()];
                let own = vec![handle.state::<commands::AppState>().output_dir(), handle.state::<commands::AppState>().settings.read().screenshots_dir()];
                // Its own thread, with a time cap: an offline share in one of the
                // folders must not hold up the sweeps below.
                std::thread::spawn(move || {
                    paths::sweep_own_temporaries(&own, std::time::Duration::from_secs(20));
                });
                std::thread::spawn(move || {
                    media::shrink::clean_stale_reservations(&dirs);
                    // Editor exports to a chosen file a crash cut short (listed part files only).
                    editor::sweep_parts(&editor::parts_list(), &|p| {
                        library_ops::recycle_each(p);
                    });
                    // Viewer overwrites: a swap a crash cut short is rolled back; kept originals go to the Recycle Bin.
                    quick_edit::sweep(&quick_edit::journal(), &|p| {
                        library_ops::recycle_each(p);
                    });
                });
            }
            // Scrolling screenshot rows left in %TEMP% by a crash.
            std::thread::spawn(snip_scroll::sweep_temp);

            if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
                /* no tray in test instances */
            } else {
                build_tray(&handle)?;
            }
            startup::mark("tray");

            // Audio tab: remembered "this app plays on that output" choices
            // are set again whenever the app starts.
            audio_routing::start_watcher(&handle);
            // One "Lastshot" in Windows' mixers: its sessions named, grouped
            // and at Lastshot's own volume.
            audio_self::init(&handle);

            // Audio tab → Cables (Pro): Lastshot's own virtual cables.
            #[cfg(feature = "pro-cables")]
            cables::init(&handle);
            // Audio tab → Devices: the Audio guard (idle until turned on).
            audio_guard::init(&handle);
            // Extension seam (`pro` feature).
            #[cfg(feature = "pro")]
            pro::init(&handle);

            if let Some(address) = files::address_arg(&std::env::args().collect::<Vec<_>>()) {
                files::request_open_outside(&handle, address);
            }
            // Started with flags (`--screenshot`): act once the app is up.
            let flags = cli::own();
            if !flags.actions.is_empty() {
                let h = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    for a in flags.actions {
                        cli::run(&h, a);
                    }
                });
            }

            floating::init(handle.state::<AppState>().settings.read().show_ui_in_captures);
            let (save_key, toggle_key, snip_key, record_key, autostart, cfg) = {
                let state = handle.state::<AppState>();
                let s = state.settings.read();
                (
                    s.hotkey_save.clone(),
                    s.hotkey_toggle.clone(),
                    s.hotkey_snip.clone(),
                    s.hotkey_record.clone(),
                    // Test copies never capture the screen on their own:
                    // a test starts the buffer on its own window.
                    s.autostart_buffer && !startup::is_test_instance(),
                    // If auto-switch is on and the game already in the foreground
                    // maps to a profile, arm the buffer with that profile's
                    // capture values from frame zero.
                    s.active_profile()
                        .map(|p| s.to_profile_config(p))
                        .unwrap_or_else(|| s.to_recorder_config()),
                )
            };

            // Keep the Windows Run key in sync with the saved preference.
            // Never from a test copy: the Run key is shared with the user's
            // real install (same name), and a test profile has the option off.
            if std::env::var_os("LASTSHOT_TEST_INSTANCE").is_none() {
                use tauri_plugin_autostart::ManagerExt;
                let want = handle.state::<AppState>().settings.read().launch_at_startup;
                let autostart = handle.autolaunch();
                let is_on = autostart.is_enabled().unwrap_or(false);
                // Written again when on, so an entry from an older version
                // gets the "start in the tray" argument.
                if want {
                    let _ = autostart.enable();
                } else if !want && is_on {
                    let _ = autostart.disable();
                }
                // The Task Scheduler backup (at sign-in and on unlock).
                std::thread::spawn(move || {
                    startup::sync_task(want);
                });
            }

            recording::sync_bar(&handle);
            // Recordings cut off last time (crash, power cut) get finished.
            recording::recover_unfinished(&handle);
            ext::after_start(&handle);
            appname::start_tracker();
            discord::start(&handle);
            // The live library: our saves and file actions, plus a folder
            // watch, sent to every window as deltas.
            library_feed::start(&handle);

            // Pinned pictures: reopen the ones that were open, own shortcut.
            frames::init(&handle);
            // A portable copy on a read-only folder keeps its data in %APPDATA%: say so once.
            if let Some(note) = paths::portable_notice() {
                log::warn!("[lastshot] {note}");
                toast::show(&handle, "Portable folder is read-only", &note);
                // Also inside the app (a Windows toast can be hidden by Focus Assist);
                // after the window has had time to load.
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    recording::notice(&h, note, "warning");
                });
            }
            // The extra screenshot hotkeys (none unless the user set them).
            snip::init_hotkeys(&handle);
            hotkeys::init_save_keys(&handle);
            for note in settings::Settings::take_load_notes() {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    recording::notice(&h, note, "warning");
                });
            }

            if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
                /* no global shortcuts in test instances */
                hotkey_guard::skip();
            } else {
                // Each on its own, retried and checked in the background;
                // failures show in Settings and as one notification.
                hotkeys::register_all(&handle, &save_key, &toggle_key, &snip_key, &record_key);
                let optional = {
                    let state = handle.state::<AppState>();
                    let s = state.settings.read();
                    [("pause", s.hotkey_pause.clone()), ("mark", s.hotkey_mark.clone()), ("unmark", s.hotkey_unmark.clone()), ("recmic", s.hotkey_rec_mic.clone()), ("lastopen", s.hotkey_last_open.clone()), ("lastdelete", s.hotkey_last_delete.clone()), ("cardhide", s.hotkey_card_hide.clone())]
                };
                for (action, key) in optional {
                    if !key.is_empty() {
                        if let Err(e) = hotkey_guard::set(&handle, action, &key) {
                            log::warn!("[lastshot] {action} hotkey: {e}");
                        }
                    }
                }
            }
            startup::mark("hotkeys");
            // The capture layer, hidden and loaded, so its shortcut only shows it.
            snip::prewarm(&handle);
            // Never leave the foreground on a window nobody can see (focus.rs).
            focus::watch(&handle);

            // Pinned window: honour the saved always-on-top preference.
            if let Some(w) = handle.get_webview_window("main") {
                let on_top = handle
                    .state::<AppState>()
                    .settings
                    .read()
                    .always_on_top;
                if on_top {
                    let _ = w.set_always_on_top(true);
                }
            }

            // Widen the asset protocol to whatever output folder is configured.
            //
            // `tauri.conf.json` can only declare a static scope
            // ($VIDEO/Lastshot/**, $HOME/Videos/Lastshot/**), but Settings lets
            // the user point the library anywhere (e.g. D:\Clips). Without this
            // the gallery thumbnails still worked (they are data URLs from Rust)
            // while the trimmer's <video> silently refused to load — the classic
            // "NO PREVIEW STREAM" on a perfectly good clip.
            if let Some(state) = handle.try_state::<AppState>() {
                let s = state.settings.read();
                allow_asset_dir(&handle, &s.output_dir);
                for dir in &s.library_folders {
                    allow_asset_dir(&handle, dir);
                }
                if !s.recording_dir.is_empty() {
                    allow_asset_dir(&handle, &s.recording_dir);
                }
            }

            // Privacy mode starts gated when the deck or desktop is focused
            // (positively known), so the ring never accumulates desktop footage
            // before the UI's first 2 s foreground poll has a chance to run.
            if handle.state::<AppState>().settings.read().privacy_pause_when_unfocused {
                handle
                    .state::<AppState>()
                    .engine
                    .set_privacy_gate(commands::privacy_should_gate());
            }

            // Arm the buffer immediately so the very first Alt+C already has
            // history behind it.
            if autostart {
                guard::want_replay(true);
                let h = handle.clone();
                tauri::async_runtime::spawn(async move {
                    let state = h.state::<AppState>();
                    let engine = Arc::clone(&state.engine);
                    let result =
                        tauri::async_runtime::spawn_blocking(move || engine.start(cfg)).await;
                    match result {
                        Ok(Ok(stats)) => {
                            startup::mark("buffer");
                            let _ = h.emit(commands::EVT_BUFFER_STATE, stats);
                        }
                        Ok(Err(e)) => {
                            let _ = h.emit(commands::EVT_ERROR, e.to_string());
                        }
                        Err(e) => {
                            let _ = h.emit(
                                commands::EVT_ERROR,
                                format!("autostart failed: {e}"),
                            );
                        }
                    }
                });
            }

            // Opt-in numbers (LASTSHOT_PERF_LOG=1): returns at once when off.
            perf::start(&handle);

            // Stats heartbeat: 1 Hz is enough for the deck's gauges and halves
            // the IPC / JSON / React work. While the deck is hidden (the normal
            // case during a match) nothing is emitted at all — a background
            // WebView render loop is exactly what makes a game lose frames.
            let h = handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(1000));
                loop {
                    ticker.tick().await;
                    let Some(state) = h.try_state::<AppState>() else {
                        break;
                    };
                    let deck_visible = h
                        .get_webview_window("main")
                        .map(|w| {
                            w.is_visible().unwrap_or(false)
                                && !w.is_minimized().unwrap_or(false)
                        })
                        .unwrap_or(false);
                    if !deck_visible {
                        continue;
                    }
                    let stats = state.engine.stats();
                    if let Err(e) = h.emit(EVT_STATS, stats) {
                        // A single failed emit (webview reload/startup race)
                        // must not kill the heartbeat forever.
                        log::warn!("[lastshot] stats emit failed: {e}");
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                // A window made again under this name needs the drop bridge again.
                explorer_fs::forget_drop_label(window.label());
                busy::forget_window(window.label());
                save_as::forget_window(window.label());
            }
            shell::on_event(window, event);
            frames::on_event(window, event);
            // Minimized windows keep less memory (webmem.rs).
            webmem::on_event(window, event);
            // The quick bar closes when the focus goes elsewhere (snip.rs).
            if window.label() == snip::SNIP_LABEL && matches!(event, tauri::WindowEvent::Focused(false)) {
                snip::on_focus_lost(window.app_handle());
            }
            // No window may sit in the invisible system-menu mode after an
            // Alt press (Alt+Tab would need two presses): see focus.rs. Every
            // window sends events from its start (size, focus); setting the
            // guard again is free.
            focus::guard_alt(window);
            if let WindowEvent::Moved(pos) = event {
                if window.label() == recording::BAR_LABEL {
                    recording::on_bar_moved(window.app_handle(), pos.x, pos.y);
                }
                if window.label() == snip::SNIP_LABEL {
                    snip::on_moved(window.app_handle(), pos.x, pos.y);
                }
                if window.label().starts_with(frames::BAR_PREFIX) {
                    frames::on_bar_moved(window.app_handle(), window.label(), pos.x, pos.y);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                // The capture layer stays for the next open: a close (Alt+F4)
                // is a cancel.
                if window.label() == snip::SNIP_LABEL {
                    api.prevent_close();
                    snip::on_close_requested(window.app_handle());
                    return;
                }
                if window.label() == present::PRESENT_LABEL
                    || window.label() == present::DRAW_BAR_LABEL
                    || window.label() == recording::BAR_LABEL {
                    return;
                }
                // Closing the main window never stops the engine: it goes to
                // the tray (closed for real, or hidden; startup.rs).
                if window.label() == shell::MAIN && startup::on_main_close(window) {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(invoke_handler(tauri::generate_handler![
            discord_send::discord_webhook_check,
            discord_send::discord_webhook_send,
            discord_send::discord_webhook_cancel,
            commands::start_replay_buffer,
            commands::restart_replay_buffer,
            commands::stop_replay_buffer,
            commands::get_engine_stats,
            commands::recorder_counters,
            commands::set_buffer_seconds,
            commands::preview_save_card,
            commands::hide_save_card,
            commands::notice_games,
            commands::save_instant_replay,
            commands::get_recorded_clips,
            commands::get_clip_thumbnail,
            commands::trim_clip,
            commands::split_clip,
            commands::delete_clip,
            commands::delete_clips,
            commands::delete_all_clips,
            commands::copy_clips_to_clipboard,
            commands::set_clips_favorite,
            commands::add_clips_tag,
            commands::remove_clips_tag,
            commands::rename_clip,
            commands::extract_png_frame,
            commands::save_png_snapshot,
            commands::copy_clip_to_clipboard,
            commands::reveal_clip_in_folder,
            commands::export_file_to,
            commands::open_output_folder,
            commands::open_clip_external,
            commands::get_settings,
            commands::update_settings,
            commands::preview_audio_volumes,
            commands::get_monitors,
            commands::get_audio_input_devices,
            commands::get_foreground_game,
            commands::get_discord_status,
            commands::retry_discord,
            commands::get_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::set_profile_map,
            commands::apply_profile,
            commands::cleanup_old_clips,
            commands::take_quit_ask,
            busy::quit_reasons,
            busy::set_window_work,
            busy::set_tray_job,
            commands::preview_old_clips,
            commands::open_recycle_bin,
            commands::set_clip_favorite,
            commands::set_clip_tags,
            commands::set_privacy_gate,
            commands::get_power_state,
            commands::open_releases_page,
            commands::open_about_link,
            assoc::open_default_apps,
            about::about_info,
            updater::update,
            files::take_viewer_queue,
            about::open_data_folder,
            commands::hide_main_window,
            background::background_status,
            commands::quit_app,
            commands::simulate_device_loss,
            share::shrink_clip,
            share::save_gif,
            share::export_clip,
            share::cancel_shrink,
            recording::start_recording,
            recording::toggle_pause_recording,
            recording::cancel_record_countdown,
            recording::preview_record_file_name,
            recording::diagnose_clip,
            recording::repair_clip,
            recording::encoder_caps,
            recording::stop_recording,
            recording::pause_recording,
            recording::get_bar_state,
            recording::set_mic_muted,
            recording::show_main_window,
            recording::discard_recording,
            recording::cancel_area_crop,
            recording::add_marker,
            recording::undo_mark,
            recording::hide_bar,
            recording::show_bar,
            recording::set_bar_compact,
            recording::set_drawing,
            recording::snap_recording,
            recording::keep_saved_card,
            recording::dismiss_saved_card,
            files::get_disk_info,
            files::move_clip_to_library,
            files::open_video_file,
            files::take_pending_open,
            files::opened_files,
            share::start_clip_drag,
            snip::start_snip,
            snip::snip_get_capture,
            snip::snip_picture,
            snip::snip_ready,
            warm::warm_ask,
            snip::snip_shown,
            snip::snip_cleared,
            snip::snip_expand,
            snip::snip_live,
            snip::snip_live_cursor,
            snip::snip_live_areas,
            snip::snip_rehearsed,
            snip::snip_warm_now,
            snip::snip_test_pointer,
            snip::snip_clip,
            hotkeys::hub_key_note,
            snip::snip_timings,
            snip::snip_finish,
            save_as::save_image_as,
            save_as::save_dialog_open,
            save_as::save_as_default,
            snip::snip_record,
            editor::media_info,
            editor::allow_media,
            editor::embedded_subtitles,
            editor::embedded_fonts,
            editor::viewer_media_info,
            editor::audio_variant,
            editor::sound_track_file,
            viewer_io::viewer_read_text,
            viewer_io::viewer_write_text,
            viewer_io::viewer_real_ts,
            viewer_io::viewer_video_index,
            viewer_io::viewer_read_span,
            viewer_io::viewer_free_memory,
            media_server::media_base,
            media_facts::media_facts,
            file_id::file_ids,
            editor::render_project,
            quick_edit::quick_edit_save,
            quick_edit::quick_edit_undo,
            quick_edit::cut_keyframes,
            editor::editor_export,
            projects::project_dir,
            projects::project_list,
            projects::project_write,
            projects::project_read,
            projects::project_recycle,
            notes::notes_prefs,
            notes::notes_set_prefs,
            notes::notes_list,
            notes::notes_search,
            notes::note_read,
            notes::note_stat_time,
            notes::note_write,
            notes::note_create,
            notes::note_today,
            notes::note_append,
            notes::note_rename,
            notes::note_move,
            notes::note_recycle,
            notes::note_folder_new,
            notes::note_folder_rename,
            notes::note_folder_recycle,
            notes::note_asset,
            notes::note_versions,
            notes::note_version_text,
            notes::notes_stat,
            notes::note_open_url,
            textfile::text_read,
            textfile::text_write,
            textfile::text_stat_time,
            textfile::pdf_allow,
            editor_media::audio_peaks,
            editor_media::audio_peaks_cancel,
            wave_stream::audio_wave_stream,
            wave_stream::audio_wave_front,
            editor_media::video_thumbs,
            editor_media::export_audio,
            editor_media::audio_formats,
            commands::list_windows,
            recording::start_recording_source,
            recording::set_capture_source,
            library_feed::get_library,
            library_feed::library_watch_dirs,
            library_ops::library_dirs,
            library_ops::create_clip_folder,
            library_ops::move_clips,
            library_ops::copy_clips_to,
            library_ops::rename_library_item,
            library_ops::recycle_items,
            library_ops::fs_without_recycle_bin,
            library_ops::delete_items_permanently,
            explorer_fs::fs_list_dir,
            explorer_fs::fs_drives,
            explorer_fs::fs_known_folders,
            explorer_fs::fs_search,
            fs_search::fs_search_start,
            fs_search::fs_search_cancel,
            explorer_fs::fs_transfer,
            explorer_fs::fs_restore,
            explorer_fs::fs_move_back,
            explorer_fs::fs_set_clipboard,
            explorer_fs::fs_clipboard_files,
            explorer_fs::fs_open_with,
            explorer_fs::fs_properties,
            explorer_fs::start_file_drag,
            media::voice::get_audio_levels,
            media::audio::record_sources_view,
            media::audio::record_stream_levels,
            media::audio::record_tracks_now,
            hotkey_guard::get_hotkey_status,
            hotkey_guard::retry_hotkeys,
            startup::crash_for_test,
            ui_guard::ui_guard_info,
            ui_guard::ui_beat,
            ui_guard::ui_guard_hold,
            ui_guard::ui_guard_release,
            ui_guard::ui_guard_pause,
            startup::startup_status,
            guard::resource_guard_status,
            guard::recorder_health,
            // Studio scenes are Lastshot Pro (the `pro` module's commands).
            snip::snip_cancel,
            snip::snip_take_focus,
            snip::open_screenshots_folder,
            snip::recent_shots,
            recording::reset_bar_position,
            floating::float_places,
            floating::float_set,
            floating::float_flags,
            floating::rounded_windows,
            floating::float_reset_all,
            recording::set_bar_mode,
            recording::get_bar_mode,
            recording::toggle_bar_collapsed_cmd,
            recording::set_bar_locked,
            recording::set_area_locked,
            recording::resnip_recording,
            snip::copy_picture_file,
            audio_routing::list_render_devices,
            audio_routing::list_audio_apps,
            audio_routing::get_app_output,
            audio_routing::set_app_output,
            audio_routing::app_output_status,
            audio_routing::app_output_retry,
            audio_routing::app_output_notice,
            audio_routing::app_output_notice_dismiss,
            audio_self::lastshot_sound_get,
            audio_self::lastshot_sound_set,
            audio_self::audio_self_report,
            audio_self::reset_stale_routes,
            shell::shell_restore,
            fresh::fresh_backups,
            fresh::fresh_start,
            fresh::fresh_restore,
            fresh::fresh_result,
            fs_thumb::fs_thumbnail,
            fs_thumb::fs_allow_preview,
            shell::shell_layout,
            shell::shell_set_active,
            shell::shell_reorder,
            shell::shell_report_strip,
            shell::shell_test_cursor,
            shell::shell_tear_out,
            shell::shell_drag_to,
            shell::shell_drop,
            shell::shell_gather,
            shell::shell_move_tab,
            shell::shell_open,
            shell::module_asks,
            shell::module_need,
            shell::module_turn_on,
            shell::shell_navigate,
            shell::shell_go,
            shell::shell_duplicate,
            shell::shell_show_tab,
            shell::shell_close_tab,
            shell::shell_reopen_closed,
            shell::shell_closed_list,
            shell::shell_pin_tab,
            shell::shell_window_fullscreen,
            shell::shell_window_on_top,
            shell::shell_focus_self,
            shell::shell_apply_scale,
            frames::viewer_copy_png,
            markup_store::markup_put,
            markup_store::markup_save,
            markup_store::markup_get,
            markup_store::markup_forget,
            markup_store::markup_ocr,
            frames::viewer_save_png,
            frames::frame_open,
            live_view::live_start,
            live_view::live_stop,
            live_view::live_pause,
            live_view::live_fps,
            live_view::live_ack,
            live_view::live_display,
            live_view::live_set_region,
            live_view::live_show_in_recordings,
            live_view::live_clip_region,
            live_view::live_repick,
            live_view::live_take_repick,
            frames::frame_list,
            frames::frame_update,
            frames::frame_set_rect,
            frames::frame_keys,
            frames::frame_chrome,
            frames::frame_bar,
            frames::frame_bar_state,
            frames::frame_bar_set,
            frames::frame_fullscreen,
            frames::frame_raise,
            frames::frame_close,
            frames::frame_close_all,
            frames::frame_closed,
            frames::frame_reopen,
            frames::frame_cursor,
            frames::frame_click_through_all,
            frames::frame_hide_all,
            frames::frame_layout,
            frames::frame_get_hotkey,
            frames::frame_set_hotkey,
            frames::frame_default_look,
            snip::snip_draw,
            snip::snip_ocr,
            snip::snip_qr,
            snip::snip_scroll,
            snip::snip_scroll_stop,
            snip::snip_scroll_manual,
            snip::ocr_languages,
            snip::ocr_install_language,
            cli::cli_info,
            commands::cleanup_over_quota,
            logs::log_view,
            logs::open_log_folder,
            settings::settings_export,
            settings::settings_export_with,
            settings::settings_read_extra,
            settings::settings_read_file,
            settings::settings_defaults,
            snip::snip_copy_text,
            snip::snip_delay,
            snip::set_snip_hotkey,
            hotkeys::set_save_key,
            hotkeys::print_screen_state,
            hotkeys::open_windows_print_screen_settings,
            errors::open_windows_page,
            present::present_info,
            present::present_grab,
            present::draw_bar_info,
            present::draw_bar_state,
            present::draw_bar_get_state,
            present::draw_bar_cmd,
            present::draw_bar_place,
            present::draw_bar_fit,
            present::present_through,
            present::present_close,
            present::present_snip,
            frames::frame_set_default_look,
            frames::frame_from_clipboard,
            frames::frame_show_panel,
            #[cfg(feature = "pro-board")]
            pro_board::board_keep_picture,
            #[cfg(feature = "pro-board")]
            pro_board::board_allow,
            audio_guard::guard_status,
            audio_guard::guard_set_settings,
            audio_guard::guard_patch_settings,
            audio_guard::guard_master,
            keytable::key_table,
            audio_guard::guard_set_default,
            audio_guard::guard_apps,
            audio_guard::guard_set_app_input,
            audio_guard::guard_set_app_volume,
            audio_guard::guard_set_app_options,
            audio_guard::guard_solo,
            audio_guard::guard_answer,
            audio_guard::guard_levels,
            audio_guard::guard_mic_mute,
            audio_guard::guard_undo,
            audio_guard::guard_questions,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building Lastshot")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { code, api, .. } = &event {
                // The last window closed: Lastshot lives on in the tray with
                // no window at all (a test copy has no tray and ends).
                if code.is_none() && app.tray_by_id(TRAY_ID).is_some() {
                    api.prevent_exit();
                    return;
                }
                if let Some(state) = app.try_state::<AppState>() {
                    hotkeys::save_pending_now(app);
                    state.engine.stop();
                }
            }
            if let tauri::RunEvent::Exit = event {
                quit_cleanup(app);
            }
        });
}

/// The app's commands, plus the Pro cables' commands and the extension
/// module's commands when built with them.
fn invoke_handler(
    free: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    #[cfg(feature = "pro-cables")]
    let cables_handler = cables::invoke_handler();
    #[cfg(feature = "pro")]
    let pro_handler = pro::invoke_handler();
    move |invoke| {
        #[cfg(feature = "pro-cables")]
        if cables::handles(invoke.message.command()) {
            return cables_handler(invoke);
        }
        #[cfg(feature = "pro")]
        if pro::handles(invoke.message.command()) {
            return pro_handler(invoke);
        }
        free(invoke)
    }
}

pub(crate) const TRAY_ID: &str = "lastshot-tray";

/// Quits Lastshot now: the engine stops, everything is saved, the tray icon goes.
/// Tells every page to write what it holds (the Editor's project) before the app or a window goes.
pub(crate) const EVT_FLUSH_NOW: &str = "lastshot://flush-now";
/// How long the pages get to write after `EVT_FLUSH_NOW`.
pub(crate) const FLUSH_WAIT_MS: u64 = 350;

pub(crate) fn quit_now(app: &tauri::AppHandle) {
    let _ = app.emit(EVT_FLUSH_NOW, ());
    std::thread::sleep(std::time::Duration::from_millis(FLUSH_WAIT_MS));
    if let Some(state) = app.try_state::<AppState>() {
        hotkeys::save_pending_now(app);
        state.engine.stop();
    }
    quit_cleanup(app);
    // Removes the tray icon (a plain exit leaves a ghost icon).
    app.cleanup_before_exit();
    std::process::exit(0);
}

/// Tray Quit: when a recording runs or the replay in memory is over 10 s,
/// the app window opens with the same question as Settings > Quit (the page
/// listens for the event and quits when answered); otherwise it quits at once.
pub(crate) const EVT_QUIT_ASK: &str = "lastshot://quit-ask";
pub(crate) fn quit_or_ask(app: &tauri::AppHandle) {
    // Something else a quit would end (a module's check, `busy`).
    let others = busy::reasons();
    let core_lost = app.try_state::<AppState>().is_some_and(|s| {
        s.engine.recording_status().is_some() || {
            let st = s.engine.stats();
            st.state == media::recorder::EngineState::Buffering && st.buffered_seconds > 10.0
        }
    });
    let worth_asking = core_lost || !others.is_empty();
    if !worth_asking {
        updater::apply_on_quit();
        quit_now(app);
        return;
    }
    // Over a full-screen game no window may open (the game would minimise),
    // so the question cannot be asked there; it must never wait for the next
    // time a window opens either. Asked without a window instead: Quit again
    // within 10 s quits.
    if let Some(k) = startup::main_blocked() {
        let mut armed = QUIT_ARMED.lock();
        if armed.is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(10)) {
            log::info!("[tray] Quit again over a full-screen app ({}): quitting", k.name());
            drop(armed);
            quit_now(app);
            return;
        }
        *armed = Some(std::time::Instant::now());
        log::info!("[tray] Quit over a full-screen app ({}): asked in a notification", k.name());
        // Every reason, the core's own included (a stream never hides that
        // a recording or the replay would be lost too).
        let mut what = others.clone();
        if core_lost {
            what.push("A recording or the replay would be lost.".to_string());
        }
        let what = what.join(" ");
        toast::show(app, "Quit Lastshot?", &format!("{what} Choose Quit again within 10 s to quit."));
        return;
    }
    // A window that does not exist yet is made now and asks when its page
    // starts (`take_quit_ask`); one that is open hears the event.
    commands::QUIT_ASK.store(true, std::sync::atomic::Ordering::Release);
    // Quit chosen in the tray menu: the user's own ask, the question shows now.
    startup::show_main_asked(app);
    let _ = app.emit(EVT_QUIT_ASK, ());
}

/// A tray Quit over a full-screen game asked in a notification: when.
static QUIT_ARMED: parking_lot::Mutex<Option<std::time::Instant>> = parking_lot::Mutex::new(None);

/// Before Lastshot quits: save the pinned pictures now, detach the cables
/// (Pro), stop the extension module, undo the Audio guard's temporary mutes,
/// release Voicemeeter.
pub(crate) fn quit_cleanup(app: &tauri::AppHandle) {
    guard::want_replay(false);
    discord::shutdown();
    startup::mark_clean_exit();
    ui_guard::mark_clean_exit();
    updater::on_clean_quit();
    frames::flush();
    // Window places and tabs, as they are now (a quit never docks tabs).
    shell::save_now(app);
    #[cfg(feature = "pro-cables")]
    cables::shutdown(app);
    #[cfg(feature = "pro")]
    pro::shutdown(app);
    audio_guard::shutdown(app);
    audio_self::shutdown(std::time::Duration::from_millis(400));
}

/// Adds `dir` to the `asset:` protocol scope so the webview can stream clips
/// from a user-chosen output folder.
///
/// `tauri.conf.json` only declares a static scope; this extends it at runtime
/// whenever the folder changes. Scoped to the single configured directory (not
/// the whole drive), and re-applied on every change rather than accumulating.
fn allow_asset_dir(app: &tauri::AppHandle, dir: &str) {
    if dir.trim().is_empty() {
        return;
    }
    let path = std::path::PathBuf::from(dir);
    if let Err(e) = app.asset_protocol_scope().allow_directory(&path, true) {
        log::warn!("[lastshot] could not widen asset scope to {dir}: {e}");
    }
}

/// The tray items whose text follows the shortcuts and the state.
struct TrayItems {
    capture: Submenu<tauri::Wry>,
    extra: [MenuItem<tauri::Wry>; 2],
    extra_shown: std::sync::Mutex<[bool; 2]>,
    save: MenuItem<tauri::Wry>,
    record: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    hub: MenuItem<tauri::Wry>,
    area: MenuItem<tauri::Wry>,
    toggle: MenuItem<tauri::Wry>,
}

fn with_key(label: &str, key: &str) -> String {
    if key.is_empty() {
        label.to_string()
    } else {
        format!("{label}\t{key}")
    }
}

/// Sets the tray texts from the settings and the state: the shortcuts as they are now, "Turn on / off
/// instant replay", "Pause / Resume recording" (only while recording) and the tooltip.
fn refresh_tray_labels(app: &tauri::AppHandle) {
    let (Some(items), Some(state)) = (app.try_state::<TrayItems>(), app.try_state::<AppState>()) else {
        return;
    };
    let (save, record, pause, hub, area) = {
        let s = state.settings.read();
        (s.hotkey_save.clone(), s.hotkey_record.clone(), s.hotkey_pause.clone(), s.hotkey_snip.clone(), s.snip_keys.area.clone())
    };
    let rec = state.engine.recording_status();
    let paused = rec.as_ref().is_some_and(|r| r.paused);
    // The one replay status every surface reads (replay_status).
    let replay = state.engine.stats().replay;
    let on = replay.switch_on;
    let _ = items.save.set_text(with_key("Save replay", &save));
    // Only when a Save writes a clip (nothing is offered while it recovers or starts with nothing held).
    let _ = items.save.set_enabled(replay.can_save);
    // "Save replay" saves the whole replay; each extra length the user set shows as its own item after it.
    {
        let keys = state.settings.read().save_keys.clone();
        let mut shown = items.extra_shown.lock().unwrap_or_else(|e| e.into_inner());
        for i in 0..2 {
            let k = keys.get(i).filter(|k| !k.key.is_empty());
            if let Some(k) = k {
                let _ = items.extra[i].set_text(with_key(&format!("Save {}", k.words()), &k.key));
            }
            if k.is_some() && !shown[i] {
                // After "Save replay" and any extra item already in front of this one.
                let pos = 1 + (0..i).filter(|j| shown[*j]).count();
                if items.capture.insert(&items.extra[i], pos).is_ok() {
                    shown[i] = true;
                }
            } else if k.is_none() && shown[i] && items.capture.remove(&items.extra[i]).is_ok() {
                shown[i] = false;
            }
        }
    }
    let _ = items.record.set_text(with_key(if rec.is_some() { "Stop recording" } else { "Start recording" }, &record));
    let _ = items.pause.set_enabled(rec.is_some());
    let _ = items.pause.set_text(with_key(if paused { "Resume recording" } else { "Pause recording" }, &pause));
    let _ = items.hub.set_text(with_key(actions::label("hub"), &hub));
    let _ = items.area.set_text(with_key(actions::label("area"), &area));
    let _ = items.toggle.set_text(if on { "Turn off instant replay" } else { "Turn on instant replay" });
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = if paused {
            "Lastshot - recording paused"
        } else if rec.is_some() {
            "Lastshot - recording"
        } else {
            use crate::media::replay_status::ReplayPhase::*;
            match replay.phase {
                On => "Lastshot - instant replay on",
                Starting => "Lastshot - instant replay starting",
                Paused => "Lastshot - instant replay paused",
                Recovering => "Lastshot - instant replay recovering (it keeps trying)",
                Failed => "Lastshot - instant replay could not start",
                Off => "Lastshot - instant replay off",
            }
        };
        let _ = &tray;
        busy::apply_tip(app, Some(tip));
    }
}

/// Tray menu: everything you need mid-game without alt-tabbing.
fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let save_key = app
        .try_state::<AppState>()
        .map(|s| s.settings.read().hotkey_save.clone())
        .unwrap_or_else(|| "Alt+C".into());
    let save = MenuItem::with_id(app, "save", with_key("Save replay", &save_key), true, None::<&str>)?;
    // The user's extra save lengths (Settings > Shortcuts): an item each while its key is set.
    let extra = [
        MenuItem::with_id(app, "save_k0", "Save the last 30 s", true, None::<&str>)?,
        MenuItem::with_id(app, "save_k1", "Save the last 2 min", true, None::<&str>)?,
    ];
    let toggle = MenuItem::with_id(app, "toggle", "Turn off instant replay", true, None::<&str>)?;
    let mark_item = MenuItem::with_id(app, "mark", "Mark a moment", true, None::<&str>)?;
    let unmark_item = MenuItem::with_id(app, "unmark", "Undo the last mark", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
    let pause_item = MenuItem::with_id(app, "pause", "Pause recording", false, None::<&str>)?;
    let record_key = app
        .try_state::<AppState>()
        .map(|s| s.settings.read().hotkey_record.clone())
        .unwrap_or_else(|| "Alt+R".into());
    let record_item = MenuItem::with_id(
        app,
        "record",
        format!("Start recording\t{record_key}"),
        true,
        None::<&str>,
    )?;
    let snip_key = app
        .try_state::<AppState>()
        .map(|s| s.settings.read().hotkey_snip.clone())
        .unwrap_or_else(|| hotkeys::default_hub_key().into());
    let snip_item = MenuItem::with_id(
        app,
        "snip",
        format!("{}\t{snip_key}", actions::label("hub")),
        true,
        None::<&str>,
    )?;
    let area_key = app.try_state::<AppState>().map(|s| s.settings.read().snip_keys.area.clone()).unwrap_or_default();
    let area_item = MenuItem::with_id(app, "snip_area", format!("{}\t{area_key}", actions::label("area")), true, None::<&str>)?;
    let snip_rec_item =
        MenuItem::with_id(app, "snip_rec", actions::label("rec"), true, None::<&str>)?;
    let bar_item =
        MenuItem::with_id(app, "bar", "Show the control bar", true, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Open Lastshot", true, None::<&str>)?;
    let gather = MenuItem::with_id(app, "gather", "Bring all windows here", true, None::<&str>)?;
    let keys_item = MenuItem::with_id(app, "keys", "Keyboard shortcuts", true, None::<&str>)?;
    let about_item = MenuItem::with_id(app, "about", "About Lastshot", true, None::<&str>)?;
    let folder = MenuItem::with_id(app, "folder", "Open save folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Lastshot", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;

    let capture = Submenu::with_id_and_items(
        app,
        "capture",
        "Capture",
        true,
        &[&save, &mark_item, &unmark_item, &record_item, &pause_item, &snip_item, &area_item, &snip_rec_item, &bar_item, &toggle],
    )?;
    let frames_menu = frames::tray_menu(app)?;
    // The newest clips and screenshots, one click to open.
    let recent = tray_recent::menu(app)?;
    let [sound_out, sound_in] = tray_sound::menus(app)?;
    let menu = Menu::with_items(app, &[&capture, &recent, &sound_out, &sound_in, &frames_menu, &sep, &show, &settings_item, &gather, &folder, &sep, &keys_item, &about_item, &sep, &quit])?;
    // These items follow the settings and the state: their text is set again when the pointer enters the icon.
    app.manage(TrayItems { capture: capture.clone(), extra: extra.clone(), extra_shown: std::sync::Mutex::new([false; 2]), save: save.clone(), record: record_item.clone(), pause: pause_item.clone(), hub: snip_item.clone(), area: area_item.clone(), toggle: toggle.clone() });
    // "Frames: turn off click-through" on top while any frame ignores the mouse.
    frames::tray_attach(app, &menu)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Lastshot")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "save" => hotkeys::trigger_save(app.clone()),
            "save_k0" => hotkeys::trigger_save_key(app.clone(), 0),
            "save_k1" => hotkeys::trigger_save_key(app.clone(), 1),
            "toggle" => hotkeys::trigger_toggle(app.clone()),
            "mark" => {
                marks::press(app, true);
            }
            "unmark" => {
                marks::undo(app, true);
            }
            "snip" => snip::begin_with(app.clone(), false, "hub-full"),
            "snip_area" => snip::begin(app.clone()),
            "snip_rec" => snip::begin_with(app.clone(), false, "rec"),
            "bar" => recording::bring_bar(app),
            "record" => recording::toggle(app.clone()),
            "show" => open_safe::open_asked(app, open_safe::Open::Main),
            "settings" => shell::open_soon_asked(app, "lastshot://settings".to_string()),
            "pause" => recording::toggle_pause(app),
            "gather" => shell::shell_gather(app.clone()),
            "keys" => shell::open_soon_asked(app, "lastshot://settings/shortcuts".to_string()),
            "about" => shell::open_soon_asked(app, "lastshot://settings/app#about".to_string()),
            "folder" => {
                if let Some(state) = app.try_state::<AppState>() {
                    let dir = state.settings.read().output_dir.clone();
                    open_safe::open_asked(app, open_safe::Open::Folder(std::path::PathBuf::from(dir)));
                }
            }
            "quit" => quit_or_ask(app),
            other => {
                if !tray_recent::on_menu(app, other) && !tray_sound::on_menu(app, other) {
                    frames::on_tray(app, other);
                }
            }
        })
        .on_tray_icon_event(|tray, event| {
            match event {
                // Once per click: Click fires on press and on release, and a
                // double-click is two clicks (both opened a window before).
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } => {
                    // The user's own click: opens now, even over a game
                    // (on its free screen when there is one).
                    open_safe::open_asked(tray.app_handle(), open_safe::Open::Main);
                }
                // Before its menu can open: Recent is read again.
                TrayIconEvent::Enter { .. } => {
                    refresh_tray_labels(tray.app_handle());
                    tray_recent::refresh(tray.app_handle());
                    tray_sound::refresh(tray.app_handle());
                }
                _ => {}
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    // Right from the first build, and again whenever the replay or a recording starts, stops or pauses.
    refresh_tray_labels(app);
    {
        use tauri::Listener;
        for evt in [commands::EVT_BUFFER_STATE, recording::EVT_RECORDING, commands::EVT_SETTINGS] {
            let h = app.clone();
            app.listen(evt, move |_| refresh_tray_labels(&h));
        }
    }
    Ok(())
}

/// Re-exported so `main.rs` stays a one-liner and integration tests can drive
/// the shortcut handler directly.
pub use tauri_plugin_global_shortcut::ShortcutState as GlobalShortcutState;
const _: fn(ShortcutState) -> bool = |s| matches!(s, ShortcutState::Pressed);
