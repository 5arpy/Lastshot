/** "Resume from 1:23": which files remember their place, and when to offer it. */
import { notifyPrefs } from "./prefs";

export type ResumeMode = "always" | "ask" | "never";
/** Clips shorter than this never resume (a short clip is watched again from the start). */
export const RESUME_MIN_DURATION = 60;
/** Nothing worth resuming before this many seconds in. */
export const RESUME_MIN_POSITION = 5;
/** Within this many seconds of the end the file counts as finished. */
export const RESUME_END_MARGIN = 10;
const KEY = "lastshot.viewer.resume";
const MODE_KEY = "lastshot.viewer.resumeMode";
const MAX = 400;

/** What else comes back with the place: the sound track, the subtitle track and the speed. */
export interface ResumeExtra {
  /** Speed (only stored when it is not 1). */
  s?: number;
  /** The sound track chosen with the switch (its index in the file). */
  a?: number;
  /** The subtitle track on show ("" = subtitles were turned off). */
  u?: string;
}
export type ResumeEntry = { t: number; d: number; at: number; /** The file's size in bytes: same name and length but another size is another file. */ z?: number } & ResumeExtra;
export type ResumeMap = Record<string, ResumeEntry>;
type Store = Pick<Storage, "getItem" | "setItem">;
const ls = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

/** Should playing time `t` of `dur` be remembered? "clear": finished or too early, forget it. */
export function resumeDecision(t: number, dur: number): "save" | "clear" | "skip" {
  if (!Number.isFinite(t) || !Number.isFinite(dur) || dur < RESUME_MIN_DURATION) return "skip";
  if (t < RESUME_MIN_POSITION || t > dur - RESUME_END_MARGIN) return "clear";
  return "save";
}

/** The position to resume at for a saved `t`, or null (too short, too early, nearly finished). */
export function resumePoint(t: number | undefined, dur: number, savedDur?: number, size?: number, savedSize?: number): number | null {
  if (t === undefined || !Number.isFinite(dur) || dur < RESUME_MIN_DURATION) return null;
  // The same name but another length: a different file (re-recorded, replaced), so its old place means nothing.
  if (savedDur !== undefined && Math.abs(savedDur - dur) > 2) return null;
  // The same name and length but another size: re-encoded or replaced, so it is another file too (when both sizes are known).
  if (savedSize !== undefined && savedSize > 0 && size !== undefined && size > 0 && savedSize !== size) return null;
  return t >= RESUME_MIN_POSITION && t <= dur - RESUME_END_MARGIN ? t : null;
}

export function readResume(store: Store | null = ls()): ResumeMap {
  try {
    const o = JSON.parse(store?.getItem(KEY) ?? "{}");
    return o && typeof o === "object" ? (o as ResumeMap) : {};
  } catch {
    return {};
  }
}

/** Remembers (or forgets) the place for `path`. Keeps the newest MAX files. */
export function writeResume(path: string, t: number, dur: number, store: Store | null = ls(), now = Date.now(), extra?: ResumeExtra & { z?: number }): void {
  const what = resumeDecision(t, dur);
  if (what === "skip" || !store) return;
  const map = readResume(store);
  if (what === "clear") delete map[path];
  else {
    const e: ResumeEntry = { t: Math.round(t * 10) / 10, d: Math.round(dur), at: now };
    if (extra?.z && extra.z > 0) e.z = Math.round(extra.z);
    if (extra?.s !== undefined && Math.abs(extra.s - 1) > 1e-6) e.s = Math.round(extra.s * 100) / 100;
    if (extra?.a !== undefined && extra.a >= 0) e.a = extra.a;
    if (extra?.u !== undefined) e.u = extra.u;
    map[path] = e;
  }
  const keys = Object.keys(map);
  if (keys.length > MAX) {
    keys.sort((a, b) => map[a].at - map[b].at);
    for (const k of keys.slice(0, keys.length - MAX)) delete map[k];
  }
  try {
    store.setItem(KEY, JSON.stringify(map));
  } catch {
    /* full or blocked: resume is a convenience */
  }
}

export function readResumeMode(store: Store | null = ls()): ResumeMode {
  let v: string | null | undefined;
  try {
    v = store?.getItem(MODE_KEY);
  } catch {
    v = null;
  }
  return v === "always" || v === "never" ? v : "ask";
}
export function writeResumeMode(m: ResumeMode, store: Store | null = ls()): void {
  queueMicrotask(notifyPrefs);
  try {
    store?.setItem(MODE_KEY, m);
  } catch {
    /* none */
  }
}
