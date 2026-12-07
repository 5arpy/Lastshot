/** Stub: small answers the main window asks for (found with the misses list; add one here when `open` lists a miss). */
import { emit, on } from "./core";
import { simEngine } from "../lib/simEngine";
import { simSourcesView } from "../lib/simRecord";

/** Every replay answer is also the buffer-state event, as the engine sends it (App listens on both). */
const buffer = <T,>(s: T): T => (emit("lastshot://buffer-state", s), s);
// The engine tells every window as its state moves on (starting, then buffering), not only at the call that began it.
simEngine.onStats((st) => emit("lastshot://buffer-state", st));
// The engine's stats event, once a second while the replay runs (as the app sends it): a sound choice
// changed mid-replay shows on Settings' "The next clip gets" and Home's pills without a restart.
let lastStats = 0;
simEngine.onStats((s) => {
  const now = Date.now();
  if (now - lastStats < 1000) return;
  lastStats = now;
  emit("lastshot://stats", s);
});
import "./audio";

const icon = (path: string): string => {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!;
  let h = 0;
  for (const ch of path) h = (h * 31 + ch.charCodeAt(0)) % 360;
  g.fillStyle = `hsl(${h} 45% 40%)`;
  g.fillRect(0, 0, 64, 64);
  return c.toDataURL("image/png");
};

on({
  fs_allow_preview: () => undefined,
  fs_thumbnail: ({ path }) => icon(String(path)),
  // Settings and the shell ask these on open (found with `ui.mjs open settings`).
  get_foreground_game: () => null,
  // The main window asks these at start beside get_settings (App.tsx).
  get_monitors: () => [
    { index: 0, name: "\\\\.\\DISPLAY1", width: 1920, height: 1080, refresh_hz: 120, primary: true, adapter: "Stub adapter" },
  ],
  get_power_state: () => ({ onBattery: false, batteryPercent: 100, availableRamBytes: 8 * 1024 ** 3, totalRamBytes: 16 * 1024 ** 3 }),
  notice_games: () => ["Valorant", "Counter-Strike 2", "Minecraft"],
  notes_prefs: () => ({ dir: "D:\\Notes", defaultDir: "D:\\Notes", session: false }),
  print_screen_state: () => null,
  startup_status: () => null,
  about_info: () => null,
  key_table: () => [],
  hub_key_note: () => null,
  get_hotkey_status: () => ({ skipped: false, keys: [] }),
  // Editor, Notes, Home (found with `open editor`, `open notes`).
  project_list: () => [],
  // A saved project: the stub keeps nothing and says where it would be (so the editor shows no "could not be saved" note over its timeline).
  project_write: ({ path, name }) => (path as string | null) || `C:/Users/You/Videos/Lastshot/Projects/${name as string}.lsproj`,
  video_thumbs: ({ times }) => (times as number[]).map(() => icon("thumb")),
  notes_list: () => [],
  guard_questions: () => [],
  get_disk_info: ({ paths }) => (paths as string[]).map((p) => ({ root: p, totalBytes: 500 * 1024 ** 3, freeBytes: 200 * 1024 ** 3 })),
  // Instant replay through the page's own simulated engine: Home's switch crashed the window on an undefined answer (card app-keys-after-click T33).
  get_engine_stats: () => simEngine.stats(),
  start_replay_buffer: async ({ bufferSeconds, targetFps }) => buffer(await simEngine.start(bufferSeconds as number, targetFps as number)),
  restart_replay_buffer: async ({ bufferSeconds, targetFps }) => (simEngine.stop(), buffer(await simEngine.start(bufferSeconds as number, targetFps as number))),
  stop_replay_buffer: () => buffer(simEngine.stop()),
  // The scenario's microphones (`?audioScenario=`), as Windows lists them.
  get_audio_input_devices: () => simSourcesView().mics,
});
