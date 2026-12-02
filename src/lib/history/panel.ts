/**
 * The history panel's own state (open, folded, where it is, which view) and
 * the messages the history sends to the person ("Undid: Move 3 items").
 * Both are per window; the panel is placed per PC and remembered.
 */
import { useSyncExternalStore } from "react";
import { allScopes, focusScope, onScopes, peekScope, type Scope, type StepResult } from "./scope";
import { askText } from "../textAsk";

export interface PanelState {
  open: boolean;
  /** Folded to a small button: the panel can cover what the person is working on. */
  folded: boolean;
  /** Distance from the right and bottom edges of the window. */
  right: number;
  bottom: number;
  w: number;
  h: number;
  /** "tab": the scope of the tab you are in; "all": every scope in time order. */
  view: "tab" | "all";
  /** A scope picked by hand in "tab" view (null = follow the tab). */
  pin: string | null;
}

const KEY = "lastshot.history.panel.v1";
const DEFAULT: PanelState = { open: false, folded: false, right: 16, bottom: 56, w: 380, h: 460, view: "tab", pin: null };

let state: PanelState = load();
const subs = new Set<() => void>();

function load(): PanelState {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<PanelState> | null;
    if (o && typeof o === "object") return { ...DEFAULT, ...o, open: false };
  } catch {
    /* defaults */
  }
  return { ...DEFAULT };
}

export const panel = {
  get: (): PanelState => state,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  set(p: Partial<PanelState>): void {
    state = { ...state, ...p };
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...state, open: false }));
    } catch {
      /* ignore */
    }
    subs.forEach((f) => f());
  },
  toggle(): void {
    panel.set({ open: !state.open, folded: false });
  },
  open(view?: "tab" | "all", pin?: string): void {
    panel.set({ open: true, folded: false, ...(view ? { view } : {}), ...(pin !== undefined ? { pin } : {}) });
  },
  close(): void {
    panel.set({ open: false });
  },
};

export const usePanel = (): PanelState => useSyncExternalStore(panel.subscribe, panel.get, panel.get);

/** The scope the panel shows in "tab" view: the pinned one, else the one Ctrl+Z goes to. */
export function panelScope(p: PanelState = state): Scope<unknown> | undefined {
  return (p.pin ? peekScope(p.pin) : undefined) ?? focusScope() ?? allScopes()[0];
}

// ------------------------------------------------------------ messages
const listeners = new Set<(msg: string, tone: "info" | "warn") => void>();
export function onHistoryNotice(f: (msg: string, tone: "info" | "warn") => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}
export function historyNotice(msg: string, tone: "info" | "warn" = "info"): void {
  listeners.forEach((f) => f(msg, tone));
}

/** What to tell the person after a step ("Undid: Split", "Skipped: ... it is gone"). */
export function describeStep(verb: "Undo" | "Redo" | "Go to", r: StepResult, none: string): { text: string; tone: "info" | "warn" } {
  const skip = r.skipped?.length ? ` (skipped ${r.skipped.map((s) => `"${s}"`).join(", ")}${r.reason ? `: ${r.reason}` : ""})` : "";
  if (r.moved > 0) return { text: `${verb === "Go to" ? "Went to" : verb === "Undo" ? "Undid" : "Redid"}: ${r.label ?? "step"}${skip}`, tone: r.skipped?.length ? "warn" : "info" };
  if (r.reason) return { text: r.reason, tone: "warn" };
  return { text: none, tone: "info" };
}

/** Subscribes a component to a scope's changes (null = nothing). Returns the scope's version. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useScopeVersion(s: Scope<any> | undefined | null): number {
  return useSyncExternalStore(
    (f) => (s ? s.subscribe(f) : () => {}),
    () => (s ? s.version : 0),
    () => 0,
  );
}

/** Re-renders when any scope is added, removed or changed. */
export function useAnyScope(): number {
  return useSyncExternalStore(
    (f) => {
      const offs = allScopes().map((s) => s.subscribe(f));
      const off = onScopes(f);
      return () => {
        offs.forEach((o) => o());
        off();
      };
    },
    () => allScopes().reduce((n, s) => n + s.version + 1, 0),
    () => 0,
  );
}

// ------------------------------------------------------------ the keys (app-wide)
/** Switch to the next / previous branch in the scope of the tab you are in. */
export async function branchFocus(dir: 1 | -1): Promise<void> {
  const s = panelScope();
  if (!s) return historyNotice("Nothing to switch here yet");
  const r = await s.switchBranch(dir);
  const fork = s.tree.forkInfo();
  const d = describeStep("Go to", r, "There is only one branch here");
  historyNotice(r.moved > 0 && fork ? `Branch ${fork.index + 1} of ${fork.count}: ${r.label ?? ""}` : d.text, d.tone);
}

/** Name the current state of the scope you are in (a named restore point). */
export async function nameFocus(): Promise<void> {
  const s = panelScope();
  if (!s) return historyNotice("Nothing to name here yet");
  const v = await askText({ title: "Name this state", ok: "Save", value: s.tree.cur.name ?? "", placeholder: "Before the colour pass" });
  if (v === null) return;
  s.rename(s.tree.current, v);
  historyNotice(v.trim() ? `Named "${v.trim()}". The history panel lists it; it is never forgotten.` : "Name removed");
}
