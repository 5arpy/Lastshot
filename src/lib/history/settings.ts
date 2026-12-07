/**
 * Undo settings (one set for the whole app, shared live between windows).
 * Kept per PC in localStorage: they are read before anything else loads.
 */
import type { TreeOpts } from "./tree";

export interface HistorySettings {
  /** "tree": every branch is kept and reachable. "linear": a plain undo / redo line (branches stay saved but hidden). */
  mode: "tree" | "linear";
  /** Steps kept per history (editor project, Files, snip...). */
  depth: number;
  /** Memory a history may take, in MB. */
  memoryMb: number;
  /** Keep histories across restarts (editor projects, Files and the app's own changes). */
  keep: boolean;
  /** Saved size limit per history, in KB. */
  keepKb: number;
  /** Rapid small steps (a slider, a burst of arrows) closer than this are one step; 0 = never. */
  groupMs: number;
  /** Undo something that no longer fits (a file is gone)? "skip" tells why and goes on, "stop" only tells. */
  whenStale: "skip" | "stop";
}

export const DEFAULT_HISTORY_SETTINGS: HistorySettings = { mode: "tree", depth: 200, memoryMb: 64, keep: true, keepKb: 1024, groupMs: 600, whenStale: "skip" };

export const HISTORY_LIMITS = {
  depth: { min: 5, max: 2000 },
  memoryMb: { min: 4, max: 1024 },
  keepKb: { min: 64, max: 8192 },
  groupMs: { min: 0, max: 5000 },
} as const;

const KEY = "lastshot.history.settings.v1";
const listeners = new Set<() => void>();
let cache: HistorySettings | null = null;

const clamp = (v: unknown, lo: number, hi: number, d: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? v : d;
  return Math.min(hi, Math.max(lo, Math.round(n)));
};

export function sanitize(o: unknown): HistorySettings {
  const x = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
  const d = DEFAULT_HISTORY_SETTINGS;
  return {
    mode: x.mode === "linear" ? "linear" : "tree",
    depth: clamp(x.depth, HISTORY_LIMITS.depth.min, HISTORY_LIMITS.depth.max, d.depth),
    memoryMb: clamp(x.memoryMb, HISTORY_LIMITS.memoryMb.min, HISTORY_LIMITS.memoryMb.max, d.memoryMb),
    keep: typeof x.keep === "boolean" ? x.keep : d.keep,
    keepKb: clamp(x.keepKb, HISTORY_LIMITS.keepKb.min, HISTORY_LIMITS.keepKb.max, d.keepKb),
    groupMs: clamp(x.groupMs, HISTORY_LIMITS.groupMs.min, HISTORY_LIMITS.groupMs.max, d.groupMs),
    whenStale: x.whenStale === "stop" ? "stop" : "skip",
  };
}

export function getHistorySettings(): HistorySettings {
  if (cache) return cache;
  try {
    cache = sanitize(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    cache = { ...DEFAULT_HISTORY_SETTINGS };
  }
  return cache;
}

export function setHistorySettings(patch: Partial<HistorySettings>): HistorySettings {
  cache = sanitize({ ...getHistorySettings(), ...patch });
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    /* full or blocked: the setting still holds for this run */
  }
  listeners.forEach((f) => f());
  return cache;
}

export function onHistorySettings(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    cache = null;
    listeners.forEach((f) => f());
  });
}

/** The tree limits these settings give. */
export const treeOpts = (s: HistorySettings = getHistorySettings()): TreeOpts => ({
  mode: s.mode,
  maxNodes: s.depth,
  maxBytes: s.memoryMb * 1024 * 1024,
  groupMs: s.groupMs,
});
