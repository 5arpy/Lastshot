/**
 * The browser preview's simulated sound engine: a few devices and apps in
 * memory, so the Audio page can be seen and tried in a plain browser
 * (`vite`, no desktop app, no real audio). Used only when the Tauri bridge is
 * absent; the desktop app never reaches it.
 */

import type { AppView, DevicePick, Endpoint, GuardSettings, GuardView, PendingQuestion, Policy, RuleStatus } from "./devices";
import { cycleList, levelText, nextInList, resolveTarget, stepVolume } from "./soundKeys";

const render: Endpoint[] = [
  { id: "r-arctis", name: "Headphones (Arctis Nova 7)", flow: "render", isDefault: true },
  { id: "r-speakers", name: "Speakers (Realtek Audio)", flow: "render", isDefault: false },
  { id: "r-tv", name: "LG TV (NVIDIA High Definition Audio)", flow: "render", isDefault: false },
  { id: "r-vm", name: "VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)", flow: "render", isDefault: false },
  { id: "r-vb1", name: "VB1 (VB-Audio Voicemeeter VAIO)", flow: "render", isDefault: false },
  { id: "r-vb3", name: "VB3 (VB-Audio Voicemeeter VAIO)", flow: "render", isDefault: false },
];
const capture: Endpoint[] = [
  { id: "c-arctis", name: "Microphone (Arctis Nova 7)", flow: "capture", isDefault: true },
  { id: "c-usb", name: "USB Condenser Microphone", flow: "capture", isDefault: false },
];

const settings: GuardSettings = {
  enabled: false,
  policy: "ask",
  notifyRestores: false,
  strict: false,
  defaults: [],
  apps: [],
  deviceRules: [],
  duck: { enabled: false, thresholdDb: -40, amountDb: 12, releaseMs: 800 },
  micMuteHotkey: "",
  volUpHotkey: "",
  volDownHotkey: "",
  volMuteHotkey: "",
  outNextHotkey: "",
  inNextHotkey: "",
  volTarget: "",
  volStep: 5,
  switchComms: false,
};

let defaultOut = "r-arctis";
let defaultIn = "c-arctis";
let micMuted = false;
let front: string | null = "valorant-win64-shipping.exe";
/** What the last key said (the indicator). */
let said = "";

const apps: AppView[] = [
  app("valorant-win64-shipping.exe", 0.8, true),
  app("discord.exe", 0.55, true),
  app("spotify.exe", 0.3, true),
  app("chrome.exe", 1, false),
];
const outputs: Record<string, DevicePick | null> = { "discord.exe": { id: "r-speakers", name: "Speakers (Realtek Audio)" } };

function app(exe: string, volume: number, playing: boolean, pids: number[] = [1000]): AppView {
  return { exe, pids, playing, recording: false, volume, mute: false, peak: playing ? 0.3 : 0, outputNow: defaultOut, inputNow: null, output: null, input: null, pref: null, solo: false };
}

// ---------------------------------------------------------------------------
// Scenarios for the proof harness (?audioScenario=...): what the real guard
// would be telling the page. Questions keep their id while the situation
// lasts, like the real guard's; "flash-old" is the old behaviour (a new id on
// every read) so the harness can show its flash detector catches it.
// ---------------------------------------------------------------------------
const scenario = (): string => {
  try {
    return new URLSearchParams(location.search).get("audioScenario") ?? "";
  } catch {
    return "";
  }
};
let pending: PendingQuestion[] = [];
const playsNow: Record<string, string> = {};
let ruleLines: RuleStatus[] = [];
let notice: string[] = [];
let flashId = 100;
function applyScenario() {
  const sc = scenario();
  if (!sc) return;
  // Apps named by their owner, not by the shared runtime they run on.
  apps.splice(0, apps.length, app("Spotify.exe", 1, true, [4100, 4101, 4102, 4103]), app("Teams.exe", 0.7, false, [5200, 5201, 5202]), app("discord.exe", 0.55, true, [6001, 6002]), app("spotify.exe", 0.3, true, [7001]));
  outputs["Spotify.exe"] = { id: "r-vb1", name: "VB1 (VB-Audio Voicemeeter VAIO)" };
  delete outputs["discord.exe"];
  ruleLines = [{ exe: "Spotify.exe", state: "ok", text: "Spotify plays on VB1 (VB-Audio Voicemeeter VAIO)" }];
  const app1 = "Spotify now plays on VB3 instead of VB1.";
  const q = (id: number, text: string, extra: Partial<PendingQuestion> = {}): PendingQuestion => ({
    id,
    text,
    title: "Spotify moved",
    kind: "app",
    asked: Date.now() - 20_000,
    restore: "Use VB1",
    keep: "Keep VB3",
    alwaysRestore: "Always use VB1",
    alwaysKeep: "Always keep VB3",
    ...extra,
  });
  if (sc === "question" || sc === "flash-old") pending = [q(7, app1)];
  const conflictQ = () => [
      q(8, "Spotify keeps switching between VB1 and VB3 (playback). Lastshot stopped moving it. Your rule says VB1.", {
        title: "Spotify uses two outputs",
        kind: "conflict",
        restore: "Use VB1",
        keep: "Leave Spotify alone",
        alwaysRestore: "Remove the rule",
        alwaysKeep: "",
      }),
    ];
  if (sc === "conflict") pending = conflictQ();
  if (sc === "both") pending = [q(7, app1), ...conflictQ()];
  // The app really plays on VB3 while these questions are open: the box in the list must say so too.
  if (["question", "flash-old", "all", "both", "conflict"].includes(sc)) playsNow["Spotify.exe"] = "r-vb3";
  if (sc === "error" || sc === "all") outputs["Teams.exe"] = { id: "r-vb1", name: "VB1 (VB-Audio Voicemeeter VAIO)" };
  if (sc === "error") ruleLines = [{ exe: "Spotify.exe", state: "ok", text: "Spotify plays on VB1 (VB-Audio Voicemeeter VAIO)" }, { exe: "Teams.exe", state: "failed", text: ERROR_TEXT }];
  if (sc === "notice") notice = ["msedgewebview2"];
  if (sc === "all") {
    pending = [q(7, app1), ...conflictQ()];
    ruleLines = [{ exe: "Spotify.exe", state: "ok", text: "" }, { exe: "Teams.exe", state: "failed", text: ERROR_TEXT }];
    notice = ["msedgewebview2"];
  }
}
const ERROR_TEXT = "Windows would not move the sound of Teams. Teams probably chooses its own output. Pick VB1 (VB-Audio Voicemeeter VAIO) in the sound settings of Teams, or restart Teams.";
const failedNow = (exe: string) => ruleLines.some((r) => r.exe === exe && r.state === "failed");
applyScenario();

function view(): GuardView {
  const flag = (l: Endpoint[], id: string) => l.map((e) => ({ ...e, isDefault: e.id === id }));
  return {
    settings: { ...settings },
    status: { tone: "info", text: "Browser preview: simulated devices and apps." },
    pending: scenario() === "flash-old" ? pending.map((p) => ({ ...p, id: ++flashId })) : pending.map((p) => ({ ...p })),
    render: flag(render, defaultOut),
    capture: flag(capture, defaultIn),
    defaults: [
      { flow: 0, role: 0, id: defaultOut, name: render.find((e) => e.id === defaultOut)?.name ?? "" },
      { flow: 0, role: 2, id: defaultOut, name: render.find((e) => e.id === defaultOut)?.name ?? "" },
      { flow: 1, role: 0, id: defaultIn, name: capture.find((e) => e.id === defaultIn)?.name ?? "" },
      { flow: 1, role: 2, id: defaultIn, name: capture.find((e) => e.id === defaultIn)?.name ?? "" },
    ],
    cableIds: [],
    micMuted,
    appOutputs: Object.entries(outputs).filter(([, d]) => d).map(([exe, d]) => ({ exe, deviceId: d!.id, deviceName: d!.name })),
    error: null,
    changes: [],
    routing: { available: true, reason: null, windowsBuild: 26100 },
    solo: null,
    latestAuto: null,
  };
}

const simMaster = { out: { v: 0.6, m: false }, in: { v: 0.8, m: false } };

export const simGuard = {
  status: async () => view(),
  setSettings: async (s: GuardSettings) => {
    Object.assign(settings, s);
    return view();
  },
  patchSettings: async (p: Partial<GuardSettings>) => {
    Object.assign(settings, p);
    return view();
  },
  setDefault: async (flow: 0 | 1, _comm: boolean, id: string) => {
    if (flow === 0) defaultOut = id;
    else defaultIn = id;
    return view();
  },
  apps: async () =>
    apps.map((a) => ({ ...a, outputNow: failedNow(a.exe) ? defaultOut : playsNow[a.exe] ?? outputs[a.exe]?.id ?? defaultOut, output: outputs[a.exe] ?? null, pref: settings.apps.find((p) => p.exe === a.exe) ?? null })),
  setAppVolume: async (exe: string, volume: number | null, mute: boolean | null) => {
    const a = apps.find((x) => x.exe === exe);
    if (a) {
      if (volume !== null) a.volume = volume;
      if (mute !== null) a.mute = mute;
    }
    return 1;
  },
  setAppOptions: async (_exe: string, _policy: Policy | null) => view(),
  setAppInput: async () => undefined,
  solo: async () => undefined,
  master: async (render: boolean, volume?: number, mute?: boolean): Promise<[number, boolean]> => {
    const m = render ? simMaster.out : simMaster.in;
    if (volume !== undefined) m.v = volume;
    if (mute !== undefined) m.m = mute;
    return [m.v, m.m];
  },
  micMute: async (m: boolean) => {
    micMuted = m;
    return m;
  },
  ruleStatus: async (): Promise<RuleStatus[]> =>
    ruleLines.length ? ruleLines : Object.keys(outputs).filter((e) => outputs[e]).map((exe) => ({ exe, state: "ok" as const, text: "" })),
  questions: async (): Promise<PendingQuestion[]> => pending.map((p) => ({ ...p, id: scenario() === "flash-old" ? ++flashId : p.id })),
  answer: async (id: number, _choice: string): Promise<GuardView> => {
    pending = pending.filter((p) => p.id !== id);
    return view();
  },
  ruleNotice: async (): Promise<string[]> => notice,
  setAppOutput: async (exe: string, id: string | null) => {
    const d = render.find((e) => e.id === id);
    outputs[exe] = d ? { id: d.id, name: d.name } : null;
    return 1;
  },
  renderDevices: async () => render.map((e) => ({ id: e.id, name: e.name, isDefault: e.id === defaultOut })),
};

/** The harness's "press a key": what the real hotkey would do, and what the indicator says. */
export function simPressKey(field: "volUpHotkey" | "volDownHotkey" | "volMuteHotkey" | "outNextHotkey" | "inNextHotkey"): string {
  if (field === "outNextHotkey" || field === "inNextHotkey") {
    const out = field === "outNextHotkey";
    const list = cycleList([], out ? render : capture, new Set());
    const n = nextInList(list, out ? defaultOut : defaultIn);
    if (!n) return (said = "No other device to switch to.");
    if (out) defaultOut = n.id;
    else defaultIn = n.id;
    return (said = n.name);
  }
  const t = resolveTarget(settings.volTarget, front);
  if ("none" in t) return (said = t.none);
  const a = apps.find((x) => x.exe.toLowerCase() === t.app.toLowerCase());
  if (!a) return (said = `${t.app} has no sound to change (it has not played anything yet).`);
  if (field === "volMuteHotkey") a.mute = !a.mute;
  else {
    a.volume = stepVolume(a.volume, field === "volUpHotkey", settings.volStep);
    a.mute = false;
  }
  return (said = levelText(a.volume, a.mute));
}

export function simSetFront(exe: string | null) {
  front = exe;
}

export function simSaid() {
  return said;
}
