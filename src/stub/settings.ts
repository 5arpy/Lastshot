/** Stub of the settings: the app's own defaults, changes kept for the session only. */
import { DEFAULT_SETTINGS } from "../lib/bridge";
import type { AppSettings, EngineStats } from "../lib/types";
import { SUGGESTED } from "../lib/modules";
import { emit, keep, on } from "./core";
import { simRecordSettings } from "../lib/simRecord";
import { simEngine } from "../lib/simEngine";
import { patchRestartsEngine } from "../lib/replayAsk";

// A profile past the first run (modules picked): the app loads these settings at start, so a
// null modules would open the first-run picker over every journey. Same modules as before a pick.
const START = (): AppSettings => ({ ...DEFAULT_SETTINGS, modules: [...SUGGESTED] });
const kept = keep<Partial<AppSettings>>("settings", START);
// A key the session never set reads as its default, as the settings file does (serde defaults):
// a journey may seed only the keys it needs (sessionStorage ls-stub:settings, then reload).
const store = { get: (): AppSettings => ({ ...START(), ...kept.get() }), set: (v: AppSettings) => kept.set(v) };

// The simulated engine records what the settings say (sources apply live, as in the app).
simRecordSettings(store.get());
simEngine.configure(store.get());

/** The buffer-state event, as the engine sends it after a restart. */
const said = () => emit("lastshot://buffer-state", simEngine.stats());

// As the exe at start (lib.rs): "Start instant replay with Lastshot" arms the replay, so a reload of the page is a
// start of the app and the replay runs again (2026-12-07: the stub showed it off after a reload).
if (store.get().autostartBuffer) {
  const s = store.get();
  void simEngine.start(s.bufferSeconds, s.targetFps).then(said);
}

// `__stub.engine({ protect: "...", protect_level: 1 })`: engine states the page cannot make (the resource guard, low
// memory, a full drive), laid over the simulated stats and sent as the engine sends them; `__stub.engine({})` clears.
// Kept for the session, so a surface opened after it (the hub, `open hub` reloads the page) reads the same state.
const engineOverlay = keep<Partial<EngineStats>>("engine", () => ({}));
simEngine.overlay = { ...engineOverlay.get() };
const w = window as unknown as { __stub?: Record<string, unknown> };
w.__stub ??= {};
w.__stub.engine = (o: Partial<EngineStats>) => {
  simEngine.overlay = { ...o };
  engineOverlay.set({ ...o });
  said();
  emit("lastshot://stats", simEngine.stats());
};

on({
  settings_defaults: () => ({ ...DEFAULT_SETTINGS }),
  get_settings: () => store.get(),
  update_settings: ({ patch }) => {
    const before = store.get();
    store.set({ ...before, ...patch });
    const now = store.get();
    simRecordSettings(now);
    // The native update_settings: the length changes the running replay live; a frame rate, quality or Light recording
    // change restarts it at once (commands.rs, Settings::engine_changed), so the stub's stats say what the exe runs.
    const restart = simEngine.isRunning() && patchRestartsEngine(patch as Record<string, unknown>, before as unknown as Record<string, unknown>);
    // (The native restart keeps what the replay holds: the simulated one keeps its recording and takes the new values.)
    simEngine.configure(now);
    if (restart || "bufferSeconds" in (patch as object)) said();
    emit("lastshot://settings", now);
    return now;
  },
});
