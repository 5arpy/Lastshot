/**
 * The browser preview's sound sources for clips: the outputs, apps and mics a
 * PC would have, by `?audioScenario=` (the proof harness), and what the
 * engine would report for a choice (the same rule as the real planner,
 * through recordSources.preview). Never reached by the desktop app.
 *
 * Scenarios:
 * - (none)        headphones + speakers, Valorant, Discord, Spotify
 * - voicemeeter   VB1 and VB3 (Voicemeeter's inputs), VB3 the Windows
 *                 default; Valorant on VB3, Discord on VB1 by its own Output
 *                 Device, Spotify on VB1; Voicemeeter plays them on the headphones
 * - laptop        one built-in speaker and the mic array
 * - refused       the voicemeeter PC on a Windows that refuses per-app sound
 */

import { appAudioLabel, joinNames, micSet, normalizeAppAudio, preview, shortDevice } from "./recordSources";
import type { AppAudio, AppSettings, AudioDevice, AudioHealth, SourceHealth, SourcesView, StreamLevel, TrackPreview } from "./types";

const scenario = (): string => {
  try {
    return new URLSearchParams(location.search).get("audioScenario") ?? "";
  } catch {
    return "";
  }
};

const VB = (n: string) => `${n} (VB-Audio Voicemeeter VAIO)`;

function world(): SourcesView {
  const sc = scenario();
  if (sc === "laptop") {
    return {
      outputs: [{ id: "r-laptop", name: "Speakers (Realtek(R) Audio)", isDefault: true, db: -100, routerInput: false }],
      apps: [
        { exe: "chrome.exe", name: "Google Chrome", db: -22, outputs: ["r-laptop"] },
        { exe: "Discord.exe", name: "Discord", db: -100, outputs: ["r-laptop"] },
      ],
      mics: [{ id: "c-array", name: "Microphone Array (Intel® Smart Sound)", isDefault: true }],
      perApp: true,
      router: null,
    };
  }
  if (sc === "voicemeeter" || sc === "refused") {
    return {
      outputs: [
        { id: "r-vb1", name: VB("VB1"), isDefault: false, db: -100, routerInput: true },
        { id: "r-vb3", name: VB("VB3"), isDefault: true, db: -100, routerInput: true },
        { id: "r-arctis", name: "Headphones (Arctis Nova 7)", isDefault: false, db: -100, routerInput: false },
        { id: "r-speakers", name: "Speakers (Realtek Audio)", isDefault: false, db: -100, routerInput: false },
      ],
      apps: [
        { exe: "VALORANT-Win64-Shipping.exe", name: "Valorant", db: -14, outputs: ["r-vb3"] },
        { exe: "Discord.exe", name: "Discord", db: -26, outputs: ["r-vb1"] },
        { exe: "Spotify.exe", name: "Spotify", db: -30, outputs: ["r-vb1"] },
        { exe: "chrome.exe", name: "Google Chrome", db: -100, outputs: ["r-vb3"] },
      ],
      mics: [
        { id: "c-arctis", name: "Microphone (Arctis Nova 7)", isDefault: true },
        { id: "c-usb", name: "USB Condenser Microphone", isDefault: false },
        { id: "c-vmout", name: "Voicemeeter Out B1 (VB-Audio Voicemeeter VAIO)", isDefault: false },
      ],
      perApp: sc !== "refused",
      router: "Voicemeeter",
      routerOutputs: ["r-arctis"],
    };
  }
  return {
    outputs: [
      { id: "r-arctis", name: "Headphones (Arctis Nova 7)", isDefault: true, db: -100, routerInput: false },
      { id: "r-speakers", name: "Speakers (Realtek Audio)", isDefault: false, db: -100, routerInput: false },
    ],
    apps: [
      { exe: "VALORANT-Win64-Shipping.exe", name: "Valorant", db: -14, outputs: ["r-arctis"] },
      { exe: "Discord.exe", name: "Discord", db: -26, outputs: ["r-speakers"] },
      { exe: "Spotify.exe", name: "Spotify", db: -30, outputs: ["r-arctis"] },
    ],
    mics: [
      { id: "c-arctis", name: "Microphone (Arctis Nova 7)", isDefault: true },
      { id: "c-usb", name: "USB Condenser Microphone", isDefault: false },
    ],
    perApp: true,
    router: null,
  };
}

/** A level that moves a little, like sound does. */
const wobble = (db: number, seed: number) => (db <= -99 ? -100 : Math.min(-1, db + Math.sin(performance.now() / 260 + seed) * 6));

/** The outputs' levels: what plays on each (a router's input also on the speakers it feeds). */
export function simSourcesView(): SourcesView {
  const w = world();
  const apps = w.apps.map((a, i) => ({ ...a, db: wobble(a.db, i) }));
  const outputs = w.outputs.map((o) => {
    const on = apps.filter((a) => a.outputs.includes(o.id)).map((a) => a.db);
    // Voicemeeter plays its inputs on the headphones.
    const fed = w.router && o.id === "r-arctis" ? apps.filter((a) => a.outputs.some((id) => w.outputs.find((x) => x.id === id)?.routerInput)).map((a) => a.db) : [];
    const db = Math.max(-100, ...on, ...fed);
    return { ...o, db };
  });
  return { ...w, apps, outputs };
}

let choice: AppAudio = { kind: "all" };
let own = false;
let mics: string[] = ["default"];
let system = true;
let mic = false;
let separate = true;

/** The stub's settings store tells the engine what to record (as update_settings does). */
export function simRecordSettings(s: Partial<AppSettings>) {
  if (s.appAudio) choice = s.appAudio;
  if (s.recordOwnSound !== undefined) own = !!s.recordOwnSound;
  if (s.micDeviceIds !== undefined || s.micDeviceId !== undefined) mics = micSet({ micDeviceId: s.micDeviceId ?? null, micDeviceIds: s.micDeviceIds ?? [] });
  if (s.captureSystemAudio !== undefined) system = s.captureSystemAudio;
  if (s.captureMicrophone !== undefined) mic = s.captureMicrophone;
  if (s.separateTracks !== undefined) separate = s.separateTracks !== false;
}

const VOICE = /^(discord|discordptb|discordcanary|vesktop|teamspeak|ts3client_win64|mumble|skype|teams|ms-teams|zoom|slack|telegram|whatsapp|signal|guilded)$/i;
const GAME = /(valorant|cs2|fortnite|roblox|minecraft|overwatch|apex|league|rocketleague|eldenring)/i;

/** The tracks a clip saved now would have (the engine's rule: Mix, then each kind heard, by app name). */
export function simTracksNow(running = true): TrackPreview {
  if (!running || !system) return { on: separate, names: ["Mix"] };
  const heard: string[][] = [[], [], []];
  const kind = (exe: string) => {
    const e = exe.replace(/\.exe$/i, "");
    return VOICE.test(e) ? 1 : GAME.test(e) ? 0 : 2;
  };
  const v = simSourcesView();
  for (const s of simStreamLevels(true).filter((x) => !x.mic && x.db > -60)) {
    if (s.key.startsWith("p:")) {
      heard[kind(s.key.slice(2))].push(s.label);
    } else if (!v.perApp) {
      heard[2].push("PC sound");
    } else {
      // A whole output or "Every app" is split app by app beside the mix.
      for (const a of preview(normalizeAppAudio(choice), v, own).apps.filter((x) => x.inClip && x.db > -60)) heard[kind(a.exe)].push(a.name);
    }
  }
  const roles = ["Game", "Voice chat", "Other apps"];
  const names = ["Mix"];
  heard.forEach((list, i) => {
    const u = [...new Set(list)];
    if (u.length) names.push(u.length === 1 ? u[0] : u.length === 2 ? `${u[0]} and ${u[1]}` : roles[i]);
  });
  if (mic) names.push("Mic");
  return { on: separate, names };
}

function micName(id: string, list: AudioDevice[]): string {
  const d = id === "default" ? list.find((m) => m.isDefault) : list.find((m) => m.id === id);
  return d ? shortDevice(d.name) : "Microphone";
}

/** The streams the engine would have open, with levels. */
export function simStreamLevels(running = true): StreamLevel[] {
  if (!running) return [];
  const v = simSourcesView();
  const out: StreamLevel[] = [];
  if (system) {
    const m = normalizeAppAudio(choice);
    const p = preview(m, v, own);
    const byOutput = m.kind === "defaultOutput" || m.kind === "outputs" || !v.perApp;
    if (byOutput) {
      const ids = m.kind === "outputs" ? m.ids : v.outputs.filter((o) => o.isDefault).map((o) => o.id);
      for (const id of ids) {
        const o = v.outputs.find((x) => x.id === id);
        if (o) out.push({ key: `d:${id}`, label: shortDevice(o.name), mic: false, db: o.db });
      }
    } else if (m.kind === "all" && !v.router) {
      out.push({ key: "x:1", label: "Every app", mic: false, db: Math.max(-100, ...p.apps.map((a) => a.db)) });
    } else {
      for (const a of p.apps.filter((x) => x.inClip)) out.push({ key: `p:${a.exe}`, label: a.name, mic: false, db: a.db });
      if (own) out.push({ key: "p:lastshot", label: "Lastshot", mic: false, db: -100 });
    }
  }
  if (mic) for (const [i, id] of mics.entries()) out.push({ key: `m:${id}`, label: micName(id, v.mics), mic: true, db: wobble(-28, 9 + i) });
  return out;
}

/** What the engine's audio_sources would say while it runs. */
export function simAudioHealth(running: boolean): AudioHealth {
  const off: SourceHealth = { wanted: false, state: "off", device: "", scope: "", note: null };
  const v = simSourcesView();
  const sources = simStreamLevels(running).map(({ key, label, mic: m }) => ({ key, label, mic: m }));
  let pc: SourceHealth = off;
  if (system) {
    const m = normalizeAppAudio(choice);
    const p = preview(m, v, own);
    let label = appAudioLabel(m, v.outputs);
    if (m.kind === "defaultOutput" || (m.kind === "all" && !v.perApp)) label = `Windows default output (${shortDevice(v.outputs.find((o) => o.isDefault)?.name ?? "")})`;
    else if (m.kind === "all" && v.router) label = `Every output, without ${v.router}'s copy`;
    pc = { wanted: true, state: running ? "ok" : "off", device: label, scope: "", note: null, elsewhere: null };
    if (running) {
      const lost = p.apps.filter((a) => !a.inClip && a.db > -60 && (m.kind === "defaultOutput" || m.kind === "outputs" || !v.perApp)).sort((a, b) => b.db - a.db)[0];
      const extra = p.notes.find((n) => !/leaves .* copy out/.test(n)) ?? (p.missing.length ? `Not connected now: ${joinNames(p.missing.map(() => "an output you picked"))}. Recorded again when it's back.` : null);
      if (m.kind === "apps" && p.waiting.length === m.exes.length) {
        pc = { ...pc, state: "waiting", note: `Waiting for ${joinNames(p.waiting)}: you record only ${p.waiting.length > 1 ? "their" : "its"} sound, and ${p.waiting.length > 1 ? "none of them is" : "it isn't"} running.` };
      } else if (lost) {
        const a = v.apps.find((x) => x.exe === lost.exe);
        const id = a?.outputs[0] ?? "";
        pc = { ...pc, state: "silent", note: `${lost.name} plays on ${lost.on[0] ?? "another output"}, which isn't recorded.`, elsewhere: { app: lost.name, exe: lost.exe, deviceId: id, device: lost.on[0] ?? "" } };
      } else if (extra) {
        pc = { ...pc, state: "note", note: extra };
      }
    }
  }
  let micH: SourceHealth = off;
  if (mic) {
    micH = { wanted: true, state: running ? "ok" : "off", device: joinNames(mics.map((id) => micName(id, v.mics))), scope: "", note: null };
  }
  return { pc, mic: micH, sources };
}
