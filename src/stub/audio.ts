/**
 * Stub: the sound guard (Settings > Sound) answers through the browser preview's simulated engine, so the
 * Devices section, its "Changed by Lastshot" list (`?audioScenario=auto`) and its Undo can be used on screen.
 */
import { simGuard } from "../lib/simAudio";
import { simEngine } from "../lib/simEngine";
import { simSourcesView, simStreamLevels, simTracksNow } from "../lib/simRecord";
import type { GuardSettings, Policy } from "../lib/devices";
import { on } from "./core";

on({
  // What clips record (Settings > Audio's picker, the Audio page's "in clips"): `?audioScenario=voicemeeter|laptop|refused`.
  record_sources_view: () => simSourcesView(),
  record_stream_levels: () => simStreamLevels(simEngine.isRunning()),
  record_tracks_now: () => simTracksNow(simEngine.isRunning()),
  get_audio_levels: () => {
    const l = simStreamLevels(simEngine.isRunning());
    const top = (mic: boolean) => Math.max(-100, ...l.filter((s) => s.mic === mic).map((s) => s.db));
    const gameDb = top(false);
    const micDb = top(true);
    return { gameDb, micDb, clipDb: Math.max(gameDb, micDb), limitDb: 0 };
  },
  guard_status: () => simGuard.status(),
  guard_set_settings: ({ settingsNew }) => simGuard.setSettings(settingsNew as GuardSettings),
  guard_patch_settings: ({ patch }) => simGuard.patchSettings(patch as Partial<GuardSettings>),
  guard_set_default: ({ flow, comm, id }) => simGuard.setDefault(flow as 0 | 1, Boolean(comm), String(id)),
  guard_apps: () => simGuard.apps(),
  guard_set_app_input: () => simGuard.setAppInput(),
  guard_set_app_volume: ({ exe, volume, mute }) => simGuard.setAppVolume(String(exe), volume as number | null, mute as boolean | null),
  guard_set_app_options: ({ exe, policy }) => simGuard.setAppOptions(String(exe), policy as Policy | null),
  guard_solo: () => simGuard.solo(),
  guard_answer: ({ id, choice }) => simGuard.answer(Number(id), String(choice)),
  guard_levels: () => ({ output: 0.3, mic: 0.1 }),
  guard_mic_mute: ({ mute }) => simGuard.micMute(Boolean(mute)),
  guard_master: ({ render, volume, mute }) => simGuard.master(Boolean(render), (volume ?? undefined) as number | undefined, (mute ?? undefined) as boolean | undefined),
  guard_undo: ({ id }) => simGuard.undo(Number(id)),
  guard_questions: () => simGuard.questions(),
  app_output_status: () => simGuard.ruleStatus(),
  app_output_retry: () => undefined,
  app_output_notice: () => simGuard.ruleNotice(),
  app_output_notice_dismiss: () => undefined,
  set_app_output: ({ exe, deviceId }) => simGuard.setAppOutput(String(exe), (deviceId ?? null) as string | null),
  list_render_devices: () => simGuard.renderDevices(),
});
