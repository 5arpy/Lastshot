import type { AppSettings } from "./types";
import { engineChanged } from "./replayTruth";

/** Replay in memory that is worth a question before it is thrown away (seconds). */
export const REPLAY_WORTH_ASKING_S = 10;

/** "4 min 20 s", "35 s", "1 h 5 min". */
export function replayLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/**
 * True when this settings patch changes what is captured or how it is encoded (the source, the frame rate after Light
 * recording's cap, quality, codec, Light recording, the monitor, sound quality), so a running engine restarts at once
 * and keeps its history (commands.rs update_settings). What PC sound and the mics record, and the length, apply live.
 */
export function patchRestartsEngine(
  patch: Record<string, unknown>,
  cur: Record<string, unknown>,
): boolean {
  return (
    ["captureSource", "captureCursor", "displayMethod"].some((k) => k in patch && JSON.stringify(patch[k]) !== JSON.stringify(cur[k])) ||
    engineChanged(patch as Partial<AppSettings>, cur as Partial<AppSettings>)
  );
}

/**
 * The question Quit asks, or null when nothing would be lost. recordingSeconds = null when no recording runs.
 * `others`: what else a quit would end, as sentences (`quit_reasons`: a live stream), said first.
 */
export function quitQuestion(recordingSeconds: number | null, replaySeconds: number, others: string[] = []): { body: string; canSave: boolean } | null {
  const longReplay = replaySeconds > REPLAY_WORTH_ASKING_S;
  if (recordingSeconds === null && !longReplay && others.length === 0) return null;
  const parts: string[] = [...others];
  if (recordingSeconds !== null) parts.push(`A recording is running (${replayLength(recordingSeconds)}). Quitting stops it and keeps the file.`);
  if (longReplay) parts.push(`The replay in memory (${replayLength(replaySeconds)}) is not saved unless you save it first.`);
  return { body: parts.join(" "), canSave: longReplay };
}
