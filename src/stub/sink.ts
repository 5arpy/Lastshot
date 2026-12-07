/**
 * Stub: Lastshot's own sound for the preview. The outputs the page may play on (`navigator.mediaDevices`,
 * the same names as the simulated Windows list), changeable live with
 * `window.__stub.setOutputs(["Speakers (Realtek Audio)", ...])` (a device that disappears is a shorter list),
 * the app's own volume, mute and output (`lastshot_sound_get` / `_set`), and the read-only report of
 * Lastshot's sessions and remembered routes (`audio_self_report`; `?audioScenario=stale` or
 * `__stub.setStaleRoute(true)` gives the old Windows route the Reset line is for).
 */
import { emit, on } from "./core";

const NAMES = [
  "Headphones (Arctis Nova 7)",
  "Speakers (Realtek Audio)",
  "LG TV (NVIDIA High Definition Audio)",
  "VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)",
  "VB1 (VB-Audio Voicemeeter VAIO)",
  "VB3 (VB-Audio Voicemeeter VAIO)",
];
let outs: string[] = [...NAMES];
const idOf = (n: string) => "id-" + n.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const fire = new Set<() => void>();

const md = {
  enumerateDevices: async () => [
    { kind: "audiooutput", deviceId: "default", label: "Default - " + (outs[0] ?? "Speakers"), groupId: "g" },
    ...outs.map((n) => ({ kind: "audiooutput", deviceId: idOf(n), label: n, groupId: "g" })),
    { kind: "audioinput", deviceId: "mic1", label: "Microphone (stub)", groupId: "m" },
  ],
  addEventListener: (t: string, f: () => void) => void (t === "devicechange" && fire.add(f)),
  removeEventListener: (t: string, f: () => void) => void (t === "devicechange" && fire.delete(f)),
};
try {
  Object.defineProperty(navigator, "mediaDevices", { value: md, configurable: true });
} catch {
  /* the browser's own list stays */
}

// The element's setSinkId, which headless Chrome may refuse for a made-up device: remember it so the page reads it back.
const proto = HTMLMediaElement.prototype as HTMLMediaElement & { sinkId?: string; setSinkId?: (id: string) => Promise<void> };
const mem = new WeakMap<object, string>();
Object.defineProperty(proto, "sinkId", { configurable: true, get() { return mem.get(this) ?? ""; } });
proto.setSinkId = function (this: object, id: string) {
  mem.set(this, id);
  return Promise.resolve();
};

let own = { volume: 0.8, mute: false, output: "", outputName: "" };
let stale = new URLSearchParams(location.search).get("audioScenario") === "stale";
const report = () => ({
  sound: own,
  watching: true,
  ownPids: [4100, 4120, 4188],
  sessions: [
    { pid: 4188, exe: "msedgewebview2.exe", lastshotProcess: false, endpoint: "Headphones (Arctis Nova 7)", endpointId: "r-arctis", displayName: "Lastshot", iconPath: "lastshot.exe,0", grouped: true, named: true, hidden: false, state: "active", volume: own.volume, mute: own.mute },
  ],
  streams: [{ stream: "pcSound", hidden: true, detail: "" }],
  routes: [
    { exe: "lastshot.exe", exePath: "C:\\Program Files\\Lastshot\\lastshot.exe", pids: [4100], kind: "lastshot", output: null, outputName: "", mic: null, micName: "", sharedWith: [], error: "" },
    {
      exe: "msedgewebview2.exe",
      exePath: "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\131.0\\msedgewebview2.exe",
      pids: [4120, 4188],
      kind: "windowRuntime",
      output: stale ? "r-vb3" : null,
      outputName: stale ? "VB3 (VB-Audio Voicemeeter VAIO)" : "",
      mic: null,
      micName: "",
      sharedWith: stale ? ["Microsoft Teams"] : [],
      error: "",
    },
  ],
  retiredRules: [],
  staleRoutes: stale,
  unnamed: 0,
});
on({
  lastshot_sound_get: () => own,
  lastshot_sound_set: ({ volume, mute, output, outputName }) => {
    own = {
      volume: typeof volume === "number" ? volume : own.volume,
      mute: typeof mute === "boolean" ? mute : own.mute,
      output: typeof output === "string" ? (output === "default" ? "" : output) : own.output,
      outputName: typeof output === "string" ? (output && output !== "default" ? String(outputName ?? "") : "") : own.outputName,
    };
    emit("lastshot://own-sound", own);
    return own;
  },
  audio_self_report: () => report(),
  reset_stale_routes: () => {
    const cleared = stale ? ["msedgewebview2.exe"] : [];
    stale = false;
    return { cleared, failed: [] };
  },
});

const w = window as unknown as { __stub?: object };
w.__stub ??= {};
Object.assign(w.__stub, {
  setOutputs: (names: string[]) => {
    outs = names;
    fire.forEach((f) => f());
  },
  /** What the page's media elements were last told to play on. */
  sinkOf: (el: object) => mem.get(el) ?? "",
  /** The old Windows route on the window runtime (the Reset line). */
  setStaleRoute: (on: boolean) => void (stale = on),
  /** What the app holds as Lastshot's sound (volume, mute, output). */
  ownSound: () => own,
});
