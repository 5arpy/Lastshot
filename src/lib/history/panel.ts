/**
 * The history panel's own state (open, folded, where it is, which view) and
 * the messages the history sends to the person ("Undid: Move 3 items").
 * Both are per window; the panel is placed per PC and remembered.
 */
import { useSyncExternalStore } from "react";
import { allScopes, focusScope, onScopes, peekScope, type Scope, type StepResult } from "./scope";
import { askText } from "../textAsk";
import { GONE } from "./record";
import { undoneLabel } from "../settingNames";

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
  /** Docked beside the page (it narrows, nothing is covered) where the window has a dock; else the free card above. */
  docked: boolean;
  /** The dock's width in px, as the person dragged it. */
  dockW: number;
}

/** The dock's width bounds: never under 240 px, never more than 45 % of the window (the page keeps the rest). */
export const DOCK_MIN = 240;
export const DOCK_DEFAULT = 320;
export const dockWidth = (w: number, win: number = window.innerWidth): number => Math.round(Math.max(Math.min(DOCK_MIN, win * 0.45), Math.min(w, win * 0.45)));

const KEY = "lastshot.history.panel.v1";
const DEFAULT: PanelState = { open: false, folded: false, right: 16, bottom: 56, w: 380, h: 460, view: "tab", pin: null, docked: true, dockW: DOCK_DEFAULT };

let state: PanelState = load();
const subs = new Set<() => void>();

function load(): PanelState {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<PanelState> | null;
    // An older profile has no docked / dockW: it opens docked at the default width (card T42).
    if (o && typeof o === "object")
      return { ...DEFAULT, ...o, open: false, docked: typeof o.docked === "boolean" ? o.docked : true, dockW: Number.isFinite(o.dockW) ? Number(o.dockW) : DOCK_DEFAULT };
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

/** A toast the history wrote (an undo, a redo, "Nothing to undo here", "In Settings now"): the app shows one at a time (card T15). */
export const isHistoryNote = (title: string): boolean => /^(Undone|Redone|Undid|Redid|Went to|Nothing to (undo|redo)|In .+ now$)/.test(title);

/**
 * Undo or redo one step in a given scope (a toolbar's Undo, the history panel), said the same way as
 * Ctrl+Z anywhere (record.ts stepHere): "Undone: Volume 70 % -> 50 %" with a Redo button (card T15, I2).
 */
export async function stepScope<S>(s: Scope<S>, dir: "undo" | "redo"): Promise<StepResult> {
  const r = await (dir === "undo" ? s.undo() : s.redo());
  const skip = r.skipped?.length ? `Skipped ${r.skipped.map((x) => `"${x}"`).join(", ")}: ${r.reason ?? GONE}` : undefined;
  if (typeof window === "undefined") return r;
  const detail =
    r.moved > 0
      ? { tone: skip ? "warn" : "info", title: `${dir === "undo" ? "Undone" : "Redone"}: ${r.label ? (dir === "undo" ? undoneLabel(r.label) : r.label) : "change"}`, body: skip, action: { label: dir === "undo" ? "Redo" : "Undo", run: () => void stepScope(s, dir === "undo" ? "redo" : "undo") } }
      : { tone: "warn", title: r.reason ?? skip ?? (dir === "undo" ? "Nothing to undo here" : "Nothing to redo here") };
  window.dispatchEvent(new CustomEvent("lastshot:toast", { detail }));
  return r;
}

/** One row of an Undo button's step list: a step on the path to here, newest first. */
export interface RecentStep {
  id: number;
  label: string;
  /** How many steps a pick undoes (this one and every later one). */
  count: number;
  /** A step that cannot be undone (sent, deleted for good): the list stops there, greyed. */
  why?: string;
}

/** The last `max` steps of the path to the current state, newest first (the step dropdown beside every Undo, card T15). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function recentSteps(s: Scope<any>, max = 10): RecentStep[] {
  const t = s.tree;
  const out: RecentStep[] = [];
  for (let n = t.node(t.current); n && n.parent !== null && out.length < max; n = t.node(n.parent)) {
    if (n.kind === "snapshot") continue;
    if (n.kind === "irreversible") {
      out.push({ id: n.id, label: n.label, count: out.length + 1, why: n.why ?? "It cannot be undone" });
      break;
    }
    out.push({ id: n.id, label: n.name ?? n.label, count: out.length + 1 });
  }
  return out;
}

/**
 * Undo a step and every step after it (a pick in the step dropdown), said like Ctrl+Z: "Undone 3 steps, back to before
 * Volume 70 % -> 50 %" with a Redo button that comes back to where you were.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function undoTo(s: Scope<any>, id: number): Promise<StepResult> {
  const n = s.tree.node(id);
  const from = s.tree.current;
  if (!n || n.parent === null) return { ok: false, moved: 0, reason: "Nothing to undo here" };
  // How many steps the pick crosses, counted on the path (a state scope's jump says moved 1 for any distance).
  let crossed = 0;
  for (let c = s.tree.node(from); c && c.parent !== null; c = s.tree.node(c.parent)) {
    if (c.kind !== "snapshot") crossed++;
    if (c.id === id) break;
  }
  const r0 = await s.jump(n.parent);
  const r = r0.moved > 0 ? { ...r0, moved: Math.max(r0.moved, crossed) } : r0;
  if (typeof window === "undefined") return r;
  const skip = r.skipped?.length ? `Skipped ${r.skipped.map((x) => `"${x}"`).join(", ")}: ${r.reason ?? "it no longer fits"}` : undefined;
  const label = n.name ?? n.label;
  const detail =
    r.moved > 0
      ? {
          tone: skip ? "warn" : "info",
          title: r.moved > 1 ? `Undone ${r.moved} steps, back to before: ${label}` : `Undone: ${label}`,
          body: skip,
          action: {
            label: "Redo",
            run: () =>
              void s.jump(from).then((b) => {
                const back = b.moved > 0 ? Math.max(b.moved, r.moved) : 0;
                const title = back > 0 ? (back > 1 ? `Redone ${back} steps, back to: ${s.tree.node(from)?.name ?? s.tree.node(from)?.label ?? "where you were"}` : `Redone: ${label}`) : (b.reason ?? "Nothing to redo here");
                window.dispatchEvent(new CustomEvent("lastshot:toast", { detail: { tone: b.moved > 0 ? "info" : "warn", title } }));
              }),
          },
        }
      : { tone: "warn", title: r.reason ?? skip ?? "Nothing to undo here" };
  window.dispatchEvent(new CustomEvent("lastshot:toast", { detail }));
  return r;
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
  const v = await askText({ title: "Name this state", ok: "Save", value: s.tree.cur.name ?? "", placeholder: "Before the colour pass", rules: { free: true } });
  if (v === null) return;
  s.rename(s.tree.current, v);
  historyNotice(v.trim() ? `Named "${v.trim()}". The history panel lists it; it is never forgotten.` : "Name removed");
}
