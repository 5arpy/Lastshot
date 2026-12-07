/**
 * One way to record a value change (card app-keys-after-click T5, T13): every slider, knob,
 * number box, switch or pick writes `recordChange(...)` and the step lands in the scope of
 * the tab it was made in (scope.ts `scopeHere`). Ctrl+Z / Ctrl+Y anywhere go through
 * `stepHere` (keyFocus.ts), so a hidden tab never changes and there is one history per tab.
 *
 * A step stores only data ({key, from, to, label}): the control that applies it is looked up
 * by its key when the step runs, so a step outlives a remount and a restart (T18); a step
 * whose control is gone is skipped and says so (never a silent no-op).
 */
import { registerCommand } from "./commands";
import { isReplaying, lastChangeElsewhere, paneOf, paneOfScope, scopeHere, type Scope, type StepResult } from "./scope";
import type { HistNode } from "./tree";
import { TOAST_EVENT } from "../errorFixes";
// keyFocus.ts imports this file too; isTypingTarget is only called on an event, after both loaded.
import { isTypingTarget } from "../keyFocus";

export interface Change<T = unknown> {
  /** What changed, in the user's words: "Volume". */
  label: string;
  from: T;
  to: T;
  /** Puts a value back without recording it. */
  apply: (v: T) => void;
  /** The control's id: rapid changes with the same key are one step (a wheel burst, held arrows). */
  mergeKey?: string;
  /** False once the control is gone: its steps are skipped and say why. */
  alive?: () => boolean;
  /** Shows a value in the step's name: "Volume 70 % -> 50 %". */
  show?: (v: T) => string;
  /** Where the change was made (picks the tab's scope); default: the tab that shows. */
  el?: Element | null;
  /** A scope of the caller's own (overrides `el`). */
  scope?: Scope<unknown>;
  /** The kind of press (default: the last one the window saw, pressKind): a click and an arrow are two steps. */
  how?: string;
}

export interface ValueData {
  key: string;
  from: unknown;
  to: unknown;
  label: string;
  name: string;
  /** How many presses a merged step holds and their kind (card I2, I13): "Volume 0 % -> 30 % (3 wheel steps)". */
  presses?: number;
  how?: string;
}

export const GONE = "The control it changed is gone";

interface Live {
  apply: (v: unknown) => void;
  alive: () => boolean;
  show?: (v: unknown) => string;
}
const live = new Map<string, Live>();
let seq = 0;
const find = (key: string): Live | null => {
  const l = live.get(key);
  return l && l.alive() ? l : null;
};

/** More reasons a value step must not run (ops.ts: a store's value was changed again since); the first that answers wins. */
const valueChecks: ((d: ValueData, dir: "undo" | "redo") => string | null)[] = [];
export const addValueCheck = (f: (d: ValueData, dir: "undo" | "redo") => string | null): void => void valueChecks.push(f);

registerCommand<ValueData>("value", {
  check: (d, dir) => {
    if (!find(d.key)) return GONE;
    for (const f of valueChecks) {
      const why = f(d, (dir as "undo" | "redo") ?? "undo");
      if (why) return why;
    }
    return null;
  },
  undo: (d) => find(d.key)?.apply(d.from),
  redo: (d) => find(d.key)?.apply(d.to),
});

/** A control says it is here (on mount), so saved and earlier steps with its key find it. Returns the unbind. */
export function bindValue<T>(key: string, apply: (v: T) => void, alive: () => boolean = () => true): () => void {
  const l: Live = { apply: apply as (v: unknown) => void, alive };
  live.set(key, l);
  return () => {
    if (live.get(key) === l) live.delete(key);
  };
}

/** A merged burst says how many presses it holds, for the two kinds that merge (wheel ticks, arrow-like keys); one press says nothing. */
const PRESS_WORD: Record<string, string> = { wheel: "wheel steps", arrows: "key presses" };
const countOf = (presses = 1, how = ""): string => (presses > 1 && PRESS_WORD[how] ? ` (${presses} ${PRESS_WORD[how]})` : "");
const nameOf = (name: string, from: unknown, to: unknown, show?: (v: unknown) => string, presses?: number, how?: string): string => (show ? `${name} ${show(from)} -> ${show(to)}` : name) + countOf(presses, how);

/** The kind of press behind a change (card T35, F4): only same-kind presses on one control merge. Each pointer press,
 * each typed value and each other key is a kind of its own; the arrow-like keys are one kind (held arrows), the wheel one. */
let pressNo = 0;
let press = { how: "none", at: 0 };
const ARROWS = /^(Arrow(Up|Down|Left|Right)|Page(Up|Down))$/;
export function pressKind(e: { type: string; key?: string }, typing = false): string {
  if (e.type === "wheel") return "wheel";
  if (e.type === "pointerdown" || e.type === "mousedown") return `pointer#${++pressNo}`;
  if (typing) return `type#${++pressNo}`;
  return ARROWS.test(e.key ?? "") ? "arrows" : `key#${++pressNo}`;
}
/** Notes the press a change comes from (the listeners below; tests call it directly). */
export const notePress = (how: string, at = Date.now()): void => void (press = { how, at });
if (typeof window !== "undefined") {
  const on = (e: Event) => {
    if (e.type === "keydown" && (e as KeyboardEvent).repeat && press.how === "arrows") return void (press.at = Date.now());
    if (e.type === "keydown" && /^(Shift|Control|Alt|Meta)$/.test((e as KeyboardEvent).key)) return;
    notePress(pressKind(e as KeyboardEvent, isTypingTarget(e.target)));
  };
  for (const t of ["pointerdown", "keydown", "wheel"]) window.addEventListener(t, on, { capture: true, passive: true });
}
/** Same value, also for lists and objects (a multi-select pick): no step. */
const same = (a: unknown, b: unknown): boolean => Object.is(a, b) || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

/** Records one value change as a named step in the scope of the tab it was made in. Null while a step is being replayed or nothing changed. */
export function recordChange<T>(c: Change<T>): HistNode<unknown> | null {
  if (isReplaying() || same(c.from, c.to)) return null;
  const key = c.mergeKey ?? `change#${++seq}`;
  // A press older than the merge window says nothing about this change (a host's own change): time alone groups it.
  const how = c.how ?? (Date.now() - press.at < 1500 ? press.how : "none");
  const show = c.show as ((v: unknown) => string) | undefined;
  live.set(key, { apply: c.apply as (v: unknown) => void, alive: c.alive ?? (() => true), show });
  const s = c.scope ?? scopeHere(c.el);
  const data: ValueData = { key, from: c.from, to: c.to, name: c.label, label: nameOf(c.label, c.from, c.to, show), presses: 1, how };
  const n = s.recordCmd(
    data.label,
    { kind: "value", data },
    {
      group: c.mergeKey ? `value:${c.mergeKey}:${how}` : undefined,
      noGroup: !c.mergeKey,
      merge: (prev) => {
        const p = prev.data as ValueData;
        return prev.kind === "value" && p.key === key ? { kind: "value", data: { ...p, to: c.to, presses: (p.presses ?? 1) + 1, label: nameOf(p.name ?? c.label, p.from, c.to, show, (p.presses ?? 1) + 1, p.how ?? how) } } : null;
      },
    },
  );
  // A merged step keeps its first value: its name says where it started.
  const d = n.cmd?.data as ValueData | undefined;
  if (d && n.label !== d.label) {
    n.label = d.label;
    s.emit();
  }
  return n;
}

/** Can "Undo change" on this control run (its last step in the tab's scope)? */
export const canUndoChangeOf = (key: string | undefined, el?: Element | null): boolean => !!key && !!scopeHere(el).lastStepOf(key) && !!find(key);
/** What "Undo change" would undo, in the step's own words ("Interface size 100 % -> 130 %"), or null. */
export const undoChangeLabel = (key: string | undefined, el?: Element | null): string | null => (key ? (scopeHere(el).lastStepOf(key)?.label ?? null) : null);
/** "Undo change" on a control: its own last step, wherever it is in the tab's history. */
export function undoChangeOf(key: string, el?: Element | null): StepResult {
  const r = scopeHere(el).undoStepOf(key);
  notice(r.ok ? `Undone: ${r.label}` : (r.reason ?? "Nothing changed yet"), r.ok ? "info" : "warn");
  return r;
}

type Action = { label: string; run: () => void };
function notice(title: string, tone: "info" | "warn", action?: Action, body?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { tone, title, body, action } }));
}

/** Shows the tab a scope lives in (clicks its tab, as a person would). */
export function goToScope(s: Scope<unknown>): boolean {
  const pane = paneOfScope(s.id);
  if (!pane || pane === paneOf()) return false;
  const tab = document.querySelector<HTMLElement>(`[role="tab"][data-tab="${CSS.escape(pane)}"]`);
  tab?.click();
  return !!tab;
}

/** After "Nothing to undo here" named a change elsewhere: a second fresh Ctrl+Z (not a held key's repeat) in the same tab goes there (card T5, I7). */
let goNext: { scope: Scope<unknown>; pane: string | null; until: number; label: string } | null = null;
const GO_MS = 6000;

/** Ctrl+Z / Ctrl+Y that no surface claimed: one step in the scope of the tab that shows (card T5). A held key's repeat never goes to another tab. */
export async function stepHere(dir: "undo" | "redo", el?: Element | null, opts: { repeat?: boolean } = {}): Promise<StepResult> {
  const s = scopeHere(el);
  const can = dir === "undo" ? s.canUndo : s.canRedo;
  if (!can) {
    const none = dir === "undo" ? "Nothing to undo here" : "Nothing to redo here";
    if (opts.repeat) return { ok: false, moved: 0, reason: none };
    const go = goNext;
    goNext = null;
    if (dir === "undo" && go && Date.now() < go.until && go.pane === paneOf() && goToScope(go.scope)) {
      notice(`In ${go.scope.title} now`, "info", undefined, `Ctrl+Z again undoes: ${go.label}`);
      return { ok: false, moved: 0, reason: none };
    }
    const other = dir === "undo" ? lastChangeElsewhere(s) : null;
    if (other && paneOfScope(other.scope.id)) {
      goNext = { scope: other.scope, pane: paneOf(), until: Date.now() + GO_MS, label: other.label };
      notice(none, "info", { label: "Go there", run: () => void goToScope(other.scope) }, `The last change: ${other.label} (${other.scope.title}). Ctrl+Z again goes there`);
    } else notice(none, "info");
    return { ok: false, moved: 0, reason: none };
  }
  goNext = null;
  const r = await (dir === "undo" ? s.undo() : s.redo());
  const skip = r.skipped?.length ? `Skipped ${r.skipped.map((x) => `"${x}"`).join(", ")}: ${r.reason ?? GONE}` : undefined;
  if (r.moved > 0) {
    const back: Action = { label: dir === "undo" ? "Redo" : "Undo", run: () => void stepHere(dir === "undo" ? "redo" : "undo", el) };
    notice(`${dir === "undo" ? "Undone" : "Redone"}: ${r.label ?? "change"}`, skip ? "warn" : "info", back, skip);
  } else notice(r.reason ?? skip ?? (dir === "undo" ? "Nothing to undo here" : "Nothing to redo here"), "warn");
  return r;
}
