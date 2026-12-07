/**
 * Undo for the hub's Settings panel. The app's settings history lives in the main window only
 * (appScope is mainOnly), so in the hub window the Undo arrow and Ctrl+Z had nothing to take back.
 * The hub keeps its own short list: each change keeps its old values for a minute ("Keeps 1 min").
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { settingsLabel } from "./history/ops";

/** How long a change can be taken back. */
export const HUB_UNDO_MS = 60_000;

export interface HubUndoStep {
  label: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  at: number;
}

/** What SettingsPanel reads in place of the app history when it is hosted in the hub. */
export interface LocalSettingsHistory {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  /** Resolves to the label of the step moved, or null when nothing was left. */
  undo: () => Promise<string | null>;
  redo: () => Promise<string | null>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Pure: the steps still inside the window. */
export const liveSteps = (steps: HubUndoStep[], now: number): HubUndoStep[] => steps.filter((s) => now - s.at < HUB_UNDO_MS);

/** Pure: the before/after pair of a patch against the settings it lands on (null when nothing changes). */
export function stepOf(current: Record<string, unknown>, patch: Record<string, unknown>, now: number): HubUndoStep | null {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) {
    if (same(current[k], patch[k])) continue;
    before[k] = current[k];
    after[k] = patch[k];
  }
  const ks = Object.keys(after);
  return ks.length ? { label: settingsLabel(ks, before, after), before, after, at: now } : null;
}

/**
 * `apply` writes a patch (the hub's own patch, which does not record).
 * Returns `record(current, patch)` to call before each user change, and the history the panel shows.
 */
export function useHubSettingsUndo(apply: (p: Record<string, unknown>) => Promise<void>): {
  history: LocalSettingsHistory;
  record: (current: Record<string, unknown>, patch: Record<string, unknown>) => void;
} {
  const [undoSteps, setUndo] = useState<HubUndoStep[]>([]);
  const [redoSteps, setRedo] = useState<HubUndoStep[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const busy = useRef(false);
  const undoRef = useRef(undoSteps);
  const redoRef = useRef(redoSteps);
  undoRef.current = undoSteps;
  redoRef.current = redoSteps;

  // Wake at the oldest step's end so the arrow goes dim when its minute is up.
  useEffect(() => {
    const oldest = undoSteps[0]?.at ?? redoSteps[0]?.at;
    if (oldest === undefined) return;
    const t = window.setTimeout(() => setNow(Date.now()), Math.max(50, oldest + HUB_UNDO_MS - Date.now() + 20));
    return () => window.clearTimeout(t);
  }, [undoSteps, redoSteps]);

  const record = useCallback((current: Record<string, unknown>, patch: Record<string, unknown>) => {
    if (busy.current) return;
    const t = Date.now();
    const s = stepOf(current, patch, t);
    if (!s) return;
    setNow(t);
    setUndo((u) => [...liveSteps(u, t), s]);
    setRedo([]);
  }, []);

  const move = useCallback(
    async (dir: "undo" | "redo"): Promise<string | null> => {
      const t = Date.now();
      const from = dir === "undo" ? liveSteps(undoRef.current, t) : liveSteps(redoRef.current, t);
      const s = from[from.length - 1];
      if (!s) return null;
      busy.current = true;
      try {
        await apply(dir === "undo" ? s.before : s.after);
      } finally {
        busy.current = false;
      }
      const rest = from.slice(0, -1);
      // A redo step keeps its own time, so the arrow goes dim a minute after the change, not after the undo.
      if (dir === "undo") {
        setUndo(rest);
        setRedo((r) => [...liveSteps(r, t), s]);
      } else {
        setRedo(rest);
        setUndo((u) => [...liveSteps(u, t), s]);
      }
      setNow(t);
      return s.label;
    },
    [apply],
  );

  const u = liveSteps(undoSteps, now);
  const r = liveSteps(redoSteps, now);
  return {
    record,
    history: {
      canUndo: u.length > 0,
      canRedo: r.length > 0,
      undoLabel: u.length ? u[u.length - 1].label : null,
      redoLabel: r.length ? r[r.length - 1].label : null,
      undo: () => move("undo"),
      redo: () => move("redo"),
    },
  };
}
