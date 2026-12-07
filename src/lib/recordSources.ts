/**
 * What PC sound and the microphones put into clips: the one place that
 * names a choice ("Every output", "VB1 and VB3", "Only Valorant"), says who
 * is in the next clip and who isn't, and turns a click into a settings patch.
 * Settings, Home, the quick settings, the Audio page and the stub engine all
 * use it, so they say the same thing.
 *
 * The engine (src-tauri/src/media/procaudio.rs `plan`) is the truth while it
 * runs; `preview` here is the same rule read from the sources view, so the
 * picker can say what a choice records before the replay runs.
 */

import { prettyAppName } from "./audio";
import type { AppAudio, AppSettings, AppSource, OutputSource, SourcesView } from "./types";

/** Old one-app choices read as the new lists; an empty list is "every output". */
export function normalizeAppAudio(v: AppAudio | undefined | null): AppAudio {
  if (!v) return { kind: "all" };
  switch (v.kind) {
    case "only":
      return v.exe ? { kind: "apps", exes: [v.exe] } : { kind: "all" };
    case "except":
      return v.exe ? { kind: "allExcept", exes: [v.exe] } : { kind: "all" };
    case "apps":
    case "allExcept": {
      const exes = uniq(v.exes);
      return exes.length ? { kind: v.kind, exes } : { kind: "all" };
    }
    case "outputs": {
      const ids = uniq(v.ids);
      return ids.length ? { kind: "outputs", ids } : { kind: "all" };
    }
    default:
      return v;
  }
}

function uniq(list: string[] | undefined): string[] {
  const out: string[] = [];
  for (const x of list ?? []) {
    const t = x.trim();
    if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

/** "VB3 (VB-Audio Voicemeeter VAIO)" -> "VB3"; "Headphones (Arctis Nova 7)" -> "Headphones (Arctis Nova 7)" stays readable when the head is generic. */
export function shortDevice(name: string): string {
  const head = name.split(" (")[0].trim();
  if (!head) return name;
  // "Speakers", "Headphones", "Microphone" alone say too little: keep the brand.
  if (/^(speakers?|headphones?|headset( earphone)?|microphone|line|digital audio|realtek.*)$/i.test(head)) {
    return name.trim();
  }
  return head;
}

/** "A", "A and B", "A, B and 2 more". */
export function joinNames(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

type Named = { id: string; name: string };

/** The choice in a few words: "Every output", "VB1 and VB3", "Only Valorant and Discord", "Every app except Discord". */
export function appAudioLabel(v: AppAudio | undefined, outputs: Named[] = []): string {
  const m = normalizeAppAudio(v);
  switch (m.kind) {
    case "all":
      return "Every output";
    case "defaultOutput":
      return "Windows default output only";
    case "outputs": {
      const names = m.ids.map((id) => {
        const o = outputs.find((x) => x.id === id);
        return o ? shortDevice(o.name) : outputs.length ? "an unplugged output" : "";
      });
      return names.every(Boolean) ? joinNames(names) : m.ids.length === 1 ? "One chosen output" : `${m.ids.length} chosen outputs`;
    }
    case "apps":
      return `Only ${joinNames(m.exes.map(prettyAppName))}`;
    case "allExcept":
      return `Every app except ${joinNames(m.exes.map(prettyAppName))}`;
    default:
      return "Every output";
  }
}

/** The five ways to choose, in the order the picker lists them. */
export const MODES: { kind: "all" | "outputs" | "apps" | "allExcept" | "defaultOutput"; label: string; hint: string }[] = [
  { kind: "all", label: "Every output", hint: "Every app, wherever it plays, also on outputs that aren't Windows' default." },
  { kind: "outputs", label: "Chosen outputs", hint: "Only what plays on the outputs you tick, one or several." },
  { kind: "apps", label: "Only these apps", hint: "The game, or the game and Discord: one or several apps." },
  { kind: "allExcept", label: "Every app except", hint: "Leave out a voice chat or music." },
  { kind: "defaultOutput", label: "Windows default output only", hint: "Only what plays on Windows' default output now." },
];

/** An app in the preview: in the next clip or not, and why. */
export interface AppInClip {
  exe: string;
  name: string;
  db: number;
  /** Short names of the outputs it plays on. */
  on: string[];
  inClip: boolean;
  /** Why not, in a few words ("plays on VB1", "you left it out"); empty when in. */
  why: string;
}

export interface Preview {
  apps: AppInClip[];
  /** Apps the choice names that have no sound open now (waiting for them). */
  waiting: string[];
  /** Chosen outputs that are not connected now. */
  missing: string[];
  /** Plain notes (the router's copy, a Windows that can't split apps). */
  notes: string[];
}

const routerOf = (v: SourcesView) => v.router ?? "your sound router";

/**
 * Who the next clip hears with this choice, from what plays now. Mirrors the
 * engine's plan: Lastshot itself is left out unless `ownSound`; a sound
 * router's copy never doubles a sound (it is left out, or said plainly when
 * this Windows can't split apps).
 */
export function preview(choice: AppAudio | undefined, v: SourcesView, ownSound = false): Preview {
  const m = normalizeAppAudio(choice);
  const def = v.outputs.find((o) => o.isDefault);
  const name = (id: string) => {
    const o = v.outputs.find((x) => x.id === id);
    return o ? shortDevice(o.name) : "an unplugged output";
  };
  const outsOf = (a: AppSource) => (a.outputs.length ? a.outputs : def ? [def.id] : []);
  const notes: string[] = [];
  const missing: string[] = [];
  let waiting: string[] = [];
  const perApp = v.perApp || m.kind === "defaultOutput";
  // Without per-app sound the engine records whole outputs: the default one
  // (every mode but "chosen outputs"), or the chosen outputs as they are.
  const recordedOutputs: string[] | null =
    m.kind === "defaultOutput" || (!perApp && m.kind !== "outputs") ? (def ? [def.id] : []) : m.kind === "outputs" ? m.ids.filter((id) => v.outputs.some((o) => o.id === id)) : null;
  if (m.kind === "outputs") for (const id of m.ids) if (!v.outputs.some((o) => o.id === id)) missing.push(id);

  const apps: AppInClip[] = v.apps.map((a) => {
    const on = outsOf(a);
    let inClip = true;
    let why = "";
    if (recordedOutputs) {
      inClip = on.some((id) => recordedOutputs.includes(id));
      if (!inClip) why = `plays on ${joinNames(on.map(name)) || "another output"}`;
    } else if (m.kind === "apps") {
      inClip = m.exes.some((e) => e.toLowerCase() === a.exe.toLowerCase());
      if (!inClip) why = "not one of your apps";
    } else if (m.kind === "allExcept") {
      inClip = !m.exes.some((e) => e.toLowerCase() === a.exe.toLowerCase());
      if (!inClip) why = "you left it out";
    }
    return { exe: a.exe, name: a.name || prettyAppName(a.exe), db: a.db, on: on.map(name), inClip, why };
  });
  if (m.kind === "apps") waiting = m.exes.filter((e) => !v.apps.some((a) => a.exe.toLowerCase() === e.toLowerCase())).map(prettyAppName);

  if (!perApp) {
    notes.push(
      m.kind === "outputs"
        ? "This Windows can't record app by app, so each chosen output is recorded as it is."
        : `This Windows can't record app by app (it needs Windows 10 2004 or Windows 11), so only the Windows default output${def ? ` (${shortDevice(def.name)})` : ""} is recorded.`,
    );
  }
  if (v.router) {
    const chosenInputs = recordedOutputs ? v.outputs.filter((o) => o.routerInput && recordedOutputs.includes(o.id)) : [];
    // Where the router plays (known from its sessions), else any recorded output that isn't a router input.
    const known = v.routerOutputs && v.routerOutputs.length > 0;
    const chosenOthers = recordedOutputs ? v.outputs.filter((o) => recordedOutputs.includes(o.id) && (known ? v.routerOutputs!.includes(o.id) : !o.routerInput)) : [];
    if (perApp && (m.kind === "all" || m.kind === "allExcept" || m.kind === "apps" || (m.kind === "outputs" && chosenInputs.length > 0 && chosenOthers.length > 0))) {
      notes.push(`${routerOf(v)} plays your apps' sound again on your speakers: Lastshot records each app once and leaves ${routerOf(v)}'s copy out.`);
    } else if (!perApp && chosenInputs.length > 0 && chosenOthers.length > 0) {
      notes.push(`${joinNames(chosenInputs.map((o) => shortDevice(o.name)))} also reaches ${joinNames(chosenOthers.map((o) => shortDevice(o.name)))} through ${routerOf(v)}, so that sound may be in clips twice. Tick one of them.`);
    }
  }
  void ownSound;
  return { apps, waiting, missing, notes };
}

/** The microphones recorded: the list, else the one old pick, else Windows' default. */
export function micSet(s: Pick<AppSettings, "micDeviceId" | "micDeviceIds">): string[] {
  const list = (s.micDeviceIds ?? []).filter(Boolean);
  if (list.length) return list;
  return [s.micDeviceId || "default"];
}

/** The settings patch for a set of microphones (the old single pick kept in step for older builds). */
export function micPatch(ids: string[]): Pick<AppSettings, "micDeviceId" | "micDeviceIds"> {
  const clean = uniq(ids);
  const list = clean.length ? clean : ["default"];
  const first = list[0];
  return { micDeviceIds: list.length > 1 ? list : [], micDeviceId: first === "default" ? null : first };
}

/** Home's line under "PC sound": what it records, in the user's words. */
export function pcSoundWhat(choice: AppAudio | undefined, outputs: Named[] = []): string {
  const m = normalizeAppAudio(choice);
  if (m.kind === "all") return "Every app, wherever it plays";
  return appAudioLabel(m, outputs);
}

/** Home's line under "Microphone". */
export function micWhat(ids: string[], names: Named[] = []): string {
  if (ids.length <= 1) return "Your voice";
  const n = ids.map((id) => (id === "default" ? "Windows default" : shortDevice(names.find((d) => d.id === id)?.name ?? ""))).filter(Boolean);
  return n.length === ids.length ? joinNames(n) : `${ids.length} microphones`;
}

/** Turn one app in or out of the clip, keeping the kind of choice where it can. */
export function toggleApp(choice: AppAudio | undefined, exe: string, include: boolean, v?: SourcesView): AppAudio {
  const m = normalizeAppAudio(choice);
  const same = (e: string) => e.toLowerCase() === exe.toLowerCase();
  if (m.kind === "apps") return normalizeAppAudio({ kind: "apps", exes: include ? [...m.exes, exe] : m.exes.filter((e) => !same(e)) });
  if (m.kind === "allExcept") return normalizeAppAudio({ kind: "allExcept", exes: include ? m.exes.filter((e) => !same(e)) : [...m.exes, exe] });
  if (m.kind === "all") return include ? m : { kind: "allExcept", exes: [exe] };
  // Output choices: bring the app in by adding its outputs; leaving one out turns the choice into "every app except".
  if (include && v) {
    const a = v.apps.find((x) => same(x.exe));
    const def = v.outputs.find((o) => o.isDefault)?.id;
    const add = a?.outputs.length ? a.outputs : def ? [def] : [];
    const base = m.kind === "outputs" ? m.ids : def ? [def] : [];
    return normalizeAppAudio({ kind: "outputs", ids: [...base, ...add] });
  }
  return include ? m : { kind: "allExcept", exes: [exe] };
}

/** Add or remove one output from "chosen outputs" (starting from the default one for the other modes). */
export function toggleOutput(choice: AppAudio | undefined, id: string, on: boolean, outputs: OutputSource[]): AppAudio {
  const m = normalizeAppAudio(choice);
  const def = outputs.find((o) => o.isDefault)?.id;
  const base = m.kind === "outputs" ? m.ids : m.kind === "defaultOutput" && def ? [def] : [];
  const ids = on ? [...base, id] : base.filter((x) => x !== id);
  return ids.length ? { kind: "outputs", ids: uniq(ids) } : { kind: "outputs", ids: [] };
}
