/**
 * What the next clip's sound will hold, in plain words, from the engine's
 * per-source health (EngineStats.audio_sources). One place, so Settings,
 * Home, the quick settings and the toasts all say the same thing.
 */

import type { AudioHealth, EngineStats, SourceHealth } from "./types";

export type Tone = "ok" | "warn" | "err" | "off";

export interface SourceLine {
  /** "PC sound" | "Microphone" */
  label: string;
  tone: Tone;
  /** One short line: "Arctis Nova 7 · everything you hear · 100%". */
  text: string;
  /** The reason, when it is not fine (null when it is). */
  note: string | null;
}

/** Clip volume percent → "+3.5 dB" / "0 dB" / "muted". */
export function percentDb(percent: number): string {
  if (percent <= 0) return "muted";
  const db = 20 * Math.log10(percent / 100);
  if (Math.abs(db) < 0.05) return "0 dB";
  return `${db > 0 ? "+" : "−"}${Math.abs(db).toFixed(1)} dB`;
}

function toneOf(s: SourceHealth): Tone {
  switch (s.state) {
    case "off":
      return "off";
    case "ok":
    case "starting":
      return "ok";
    case "waiting":
    case "muted":
    case "silent":
    case "note":
      return "warn";
    case "failed":
      return "err";
  }
}

/** One source as Settings and Home show it. `volume` = its clip volume in %. */
export function sourceLine(label: string, s: SourceHealth, volume: number): SourceLine {
  if (!s.wanted || s.state === "off") {
    return { label, tone: "off", text: "Not recorded (off)", note: null };
  }
  const parts: string[] = [];
  if (s.device) parts.push(s.device);
  if (s.scope) parts.push(s.scope.charAt(0).toLowerCase() + s.scope.slice(1));
  parts.push(`${volume}% (${percentDb(volume)})`);
  const tone = toneOf(s);
  const lead = s.state === "starting" ? "Starting · " : "";
  return { label, tone, text: lead + parts.join(" · "), note: tone === "ok" ? null : s.note || "Not recorded right now" };
}

/** Both sources, or null when the engine does not report them (not running, old engine). */
export function clipSound(stats: Pick<EngineStats, "audio_sources" | "state">, pcVolume: number, micVolume: number): SourceLine[] | null {
  const h: AudioHealth | undefined = stats.audio_sources;
  if (!h || stats.state === "idle" || stats.state === "error") return null;
  return [sourceLine("PC sound", h.pc, pcVolume), sourceLine("Microphone", h.mic, micVolume)];
}

/** The problem of one source (for pills and toasts), or null. A "note" (recorded, with something worth knowing) stays in Settings. */
export function sourceProblem(s: SourceHealth | undefined): string | null {
  if (!s || !s.wanted) return null;
  if (s.state === "failed" || s.state === "waiting" || s.state === "muted" || s.state === "silent") return s.note || "Not recorded right now";
  return null;
}

/**
 * A key that changes when what the clip loses changes (for the toast
 * effect): "pc:failed:<note>|mic:ok:".
 */
export function problemKey(h: AudioHealth | undefined): string {
  if (!h) return "";
  const k = (n: string, s: SourceHealth) => (s.wanted && s.state === "failed" ? `${n}:${s.note ?? ""}` : "");
  return [k("pc", h.pc), k("mic", h.mic)].filter(Boolean).join("|");
}
