/**
 * Modules (APP-MODEL 2.2): what Lastshot can do, in plain words. The first
 * run picks from this list, Home shows what was added, and a restart opens
 * the same way. A service runs in the background while it is added (and
 * costs memory); a tool costs nothing until it is opened.
 */
import type { AppSettings } from "./types";
import type { ActionId } from "./actions";
import { replayMemoryBytes, replayUseText } from "./replayTruth";
import { lengthText } from "./quality";

export type ModuleId = "replay" | "snip" | "record" | "clips" | "editor" | "audio" | "studio" | "notes";

export interface ModuleInfo {
  id: ModuleId;
  /** The short name (Home, tabs). */
  name: string;
  /** What it does, as a user would say it. */
  about: string;
  kind: "service" | "tool";
  /** Its page, when it has one (added tools get a pinned tab). */
  address?: string;
  icon: string;
  /** The setting that holds its key, when it has one. */
  hotkey?: keyof AppSettings;
  /** What that key does (an id in actions.json), shown next to the key. */
  action?: ActionId;
}

const ALL_MODULES: ModuleInfo[] = [
  { id: "replay", name: "Instant replay", about: "Keeps the last moments of your screen, ready to save as a clip with one key", kind: "service", icon: "replay", hotkey: "hotkeySave", action: "save" },
  { id: "snip", name: "Screenshots", about: "Screenshot an area or a window, copy text from the screen, draw on it", kind: "tool", icon: "snip", hotkey: "hotkeySnip", action: "hub" },
  { id: "record", name: "Screen recording", about: "Record the screen, a window or an area, with your mic", kind: "tool", icon: "record", hotkey: "hotkeyRecord", action: "record" },
  { id: "clips", name: "Clips", about: "Your clips, recordings and shots, and any folder on the PC", kind: "tool", address: "lastshot://clips", icon: "clips" },
  { id: "editor", name: "Editor", about: "Cut, join and caption clips", kind: "tool", address: "lastshot://editor", icon: "editor" },
  { id: "audio", name: "Audio", about: "Your speakers, mic and each app's volume", kind: "tool", address: "lastshot://audio", icon: "audio" },
  { id: "notes", name: "Notes", about: "Quick notes beside your clips and files: drop clips in, jump to a time, a page for each play session", kind: "tool", address: "lastshot://notes", icon: "notes" },
  { id: "studio", name: "Studio", about: "What goes into a recording: text, webcam, pictures", kind: "tool", address: "lastshot://studio", icon: "studio" },
];

/** Studio (layers, webcam) is a Pro module: the free build does not list it. */
export const MODULES: ModuleInfo[] = ALL_MODULES.filter((m) => __PRO__ || m.id !== "studio");

/** What a new user starts with ticked. */
export const SUGGESTED: ModuleId[] = ["replay", "snip", "clips", "notes"];

export const moduleInfo = (id: string): ModuleInfo | undefined => MODULES.find((m) => m.id === id);

/** The modules the user added; before the first run picked any, the suggested ones. */
export function addedModules(s: Pick<AppSettings, "modules">): ModuleId[] {
  const m = s.modules;
  if (!m) return SUGGESTED;
  return MODULES.map((x) => x.id).filter((id) => m.includes(id));
}

/**
 * Memory instant replay takes at these settings, in MB: the kept video (with
 * room) plus capture and the encoder. Measured in the sandbox: 30 s at
 * 12 Mbit/s and 60 fps took 194 MB over the app at rest.
 */
export function replayMb(s: Pick<AppSettings, "bufferSeconds" | "bitrateKbps">): number {
  return Math.round(replayMemoryBytes(s.bufferSeconds, s.bitrateKbps) / (1024 * 1024));
}

/** The cost line under a module (the same figure as Home and Settings: replayUseText, memory and the disk part). */
export function costText(m: ModuleInfo, s: Pick<AppSettings, "bufferSeconds" | "bitrateKbps"> & Partial<Pick<AppSettings, "audioKbps" | "replayStore">>): string {
  if (m.kind === "service") return `Runs in the background, keeping the last ${lengthText(s.bufferSeconds)}: ${replayUseText(s)}`;
  return "Costs nothing until you use it";
}
