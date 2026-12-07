/**
 * A history scope: one tree plus what it needs to live in the app (who
 * applies a state, how commands run, when it is saved). Scopes are per
 * document or tab (`editor:<project>`, `snip`, `viewer:<clip>`) plus app-wide
 * ones (`files`, `app`). Ctrl+Z goes to the scope of the tab you are in; the
 * history panel can show everything in time order.
 */
import { HistoryTree, approxSize, type CmdRef, type HistNode, type NodeKind, type SavedTree } from "./tree";
import { commandDef } from "./commands";
import { getHistorySettings, onHistorySettings, treeOpts } from "./settings";

export type ScopeKind = "state" | "cmd";

export interface StepResult {
  ok: boolean;
  /** Steps that actually moved. */
  moved: number;
  /** The label of the step undone or redone (the last one). */
  label?: string;
  /** Why it stopped or skipped something. */
  reason?: string;
  /** Steps skipped because they no longer fit. */
  skipped?: string[];
}

export interface ScopeInit<S> {
  title: string;
  kind: ScopeKind;
  /** Saved across restarts when the setting is on. */
  persist?: boolean;
  rootState?: S;
  /** Where the panel files it: "Editor", "Files"... */
  group?: string;
  /** Tells whether a loaded tree still matches the world; false = start fresh. */
  accept?: (t: HistoryTree<S>) => boolean;
  /** Shared by the whole app (Files, Settings): only the main window keeps it between runs, so two windows never overwrite each other. */
  mainOnly?: boolean;
}

let mainWindow: () => boolean = () => true;
/** The app says which window is the main one (the bridge knows; this file stays free of it). */
export function setMainWindowCheck(f: () => boolean): void {
  mainWindow = f;
}
const mayKeep = (init: { persist?: boolean; mainOnly?: boolean }) => !!init.persist && (!init.mainOnly || mainWindow());

const PREFIX = "lastshot.history.tree.v1.";
const INDEX = "lastshot.history.index.v1";
/** All saved histories together stay under this (the project store shares localStorage). */
const TOTAL_BUDGET = 6 * 1024 * 1024;

type Index = Record<string, { t: number; n: number }>;
const readIndex = (): Index => {
  try {
    return JSON.parse(localStorage.getItem(INDEX) ?? "{}") as Index;
  } catch {
    return {};
  }
};
const writeIndex = (i: Index) => {
  try {
    localStorage.setItem(INDEX, JSON.stringify(i));
  } catch {
    /* ignore */
  }
};

/** Saves one tree; makes room by dropping the oldest other saves. Returns false when it could not. */
export function saveSaved(id: string, saved: SavedTree<unknown>): boolean {
  const body = JSON.stringify(saved);
  const idx = readIndex();
  const others = Object.entries(idx)
    .filter(([k]) => k !== id)
    .sort((a, b) => a[1].t - b[1].t);
  let total = others.reduce((s, [, v]) => s + v.n, 0) + body.length;
  const drop = (k: string) => {
    try {
      localStorage.removeItem(PREFIX + k);
    } catch {
      /* ignore */
    }
    delete idx[k];
  };
  while (total > TOTAL_BUDGET && others.length) {
    const [k, v] = others.shift()!;
    total -= v.n;
    drop(k);
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      localStorage.setItem(PREFIX + id, body);
      idx[id] = { t: Date.now(), n: body.length };
      writeIndex(idx);
      return true;
    } catch {
      const o = others.shift();
      if (!o) break;
      drop(o[0]);
    }
  }
  return false;
}

export function loadSaved(id: string): SavedTree<unknown> | null {
  try {
    const raw = localStorage.getItem(PREFIX + id);
    return raw ? (JSON.parse(raw) as SavedTree<unknown>) : null;
  } catch {
    return null;
  }
}

export function dropSaved(id: string): void {
  try {
    localStorage.removeItem(PREFIX + id);
    const idx = readIndex();
    delete idx[id];
    writeIndex(idx);
  } catch {
    /* ignore */
  }
}

/** While a step is being undone or redone, whatever it does is not recorded as a new step. */
let replaying = 0;
export const isReplaying = (): boolean => replaying > 0;

export class Scope<S = unknown> {
  tree: HistoryTree<S>;
  version = 0;
  readonly group: string;
  private applier: ((state: S, node: HistNode<S>) => void) | null = null;
  private subs = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** True while a command step is running. */
  busy = false;
  restoredFromSession = false;

  constructor(
    readonly id: string,
    readonly init: ScopeInit<S>,
  ) {
    this.group = init.group ?? init.title;
    let t: HistoryTree<S> | null = null;
    if (mayKeep(init) && getHistorySettings().keep) {
      const saved = loadSaved(id) as SavedTree<S> | null;
      t = saved ? HistoryTree.fromJSON<S>(saved, treeOpts()) : null;
      if (t && init.accept && !init.accept(t)) t = null;
      if (t) this.restoredFromSession = true;
    }
    this.tree = t ?? new HistoryTree<S>(treeOpts(), init.rootState);
    this.tree.setOpts(treeOpts());
  }

  get title(): string {
    return this.init.title;
  }
  get kind(): ScopeKind {
    return this.init.kind;
  }
  get attached(): boolean {
    return this.kind === "cmd" || this.applier !== null;
  }

  subscribe = (f: () => void): (() => void) => {
    this.subs.add(f);
    return () => this.subs.delete(f);
  };
  getVersion = (): number => this.version;

  /** The owner says how a state is put on screen. Returns the detach function. */
  attach(fn: (state: S, node: HistNode<S>) => void): () => void {
    this.applier = fn;
    this.emit(false);
    return () => {
      if (this.applier === fn) this.applier = null;
      this.flush();
    };
  }

  emit(save = true): void {
    this.version++;
    this.subs.forEach((f) => f());
    if (save) this.scheduleSave();
  }

  // ------------------------------------------------------------ recording
  /**
   * A state change. `prev` is the state before, `next` after. Rapid steps with
   * the same `group` key are one step (a slider drag).
   */
  record(prev: S, next: S, label: string, o: { group?: string; kind?: NodeKind; noGroup?: boolean; by?: string } = {}): HistNode<S> {
    const t = this.tree;
    // The node we stand on holds what was really there (a change made outside the history must come back on redo).
    if (t.cur.state !== prev) t.cur.state = prev;
    const n = t.commit({ label, state: next, size: approxSize(next), ...o });
    this.emit();
    return n;
  }

  /** A command already done; the node remembers how to undo it. */
  recordCmd(label: string, cmd: CmdRef, o: { group?: string; merge?: (prev: CmdRef) => CmdRef | null; kind?: NodeKind; noGroup?: boolean } = {}): HistNode<S> {
    if (replaying) return this.tree.cur;
    const n = this.tree.commit({ label, cmd, size: approxSize(cmd), ...o });
    this.emit();
    return n;
  }

  /** The state changed outside this history: a node marks it (a branch from where we were). */
  external(next: S, label = "Changed elsewhere"): HistNode<S> {
    const n = this.tree.commit({ label, state: next, kind: "external", size: approxSize(next), noGroup: true });
    this.emit();
    return n;
  }

  /** Something that cannot be undone (sent, deleted for good): listed, greyed, never stepped over. */
  irreversible(label: string, why: string): HistNode<S> {
    if (replaying) return this.tree.cur;
    const n = this.tree.commit({ label, kind: "irreversible", noGroup: true, size: 0 });
    n.why = why;
    this.emit();
    return n;
  }

  // ------------------------------------------------------------ stepping
  get canUndo(): boolean {
    return this.tree.canUndo;
  }
  get canRedo(): boolean {
    return this.tree.canRedo;
  }

  /** Undo one step (state scopes apply at once; command scopes run async). */
  undo(): Promise<StepResult> {
    return this.kind === "state" ? Promise.resolve(this.stateStep(() => this.tree.undo(), this.tree.undoLabel)) : this.cmdUndoOne();
  }
  /** One real undo: steps that no longer fit are skipped (told in `skipped`) until one works. */
  private async cmdUndoOne(): Promise<StepResult> {
    const skipped: string[] = [];
    let last: StepResult = { ok: false, moved: 0 };
    for (let i = 0; i < 1000; i++) {
      last = await this.cmdTo(() => this.tree.cur.parent);
      skipped.push(...(last.skipped ?? []));
      if (last.moved > 0 || !last.skipped?.length || getHistorySettings().whenStale === "stop" || !this.tree.canUndo) break;
    }
    return { ...last, skipped };
  }
  redo(): Promise<StepResult> {
    return this.kind === "state" ? Promise.resolve(this.stateStep(() => this.tree.redo(), this.tree.redoLabel)) : this.cmdTo(() => this.tree.redoTarget());
  }
  /** Go to any node: the panel's click. */
  jump(id: number): Promise<StepResult> {
    return this.kind === "state" ? Promise.resolve(this.stateStep(() => this.tree.jump(id), this.tree.node(id)?.label ?? null)) : this.cmdTo(() => id);
  }
  /** The next / previous branch (the keys): jumps to its tip. */
  switchBranch(dir: 1 | -1): Promise<StepResult> {
    const t = this.tree.siblingBranch(dir);
    if (t === null) return Promise.resolve({ ok: false, moved: 0, reason: "There is only one branch here" });
    return this.jump(t);
  }

  private stateStep(move: () => HistNode<S> | null, label: string | null): StepResult {
    if (!this.applier) return { ok: false, moved: 0, reason: `Open ${this.title} to step through its history` };
    const before = this.tree.current;
    const n = move();
    if (!n) return { ok: false, moved: 0 };
    // Value steps (recordChange) carry no state: they are put back by their control, and the
    // document's state is put on screen only when a real state step was crossed (card R1).
    const after = this.tree.current;
    this.tree.current = before;
    const { up, down } = this.tree.route(after);
    this.tree.current = after;
    const skipped: string[] = [];
    let reason: string | undefined;
    const onlyValues = [...up, ...down].every((id) => this.tree.node(id)?.cmd?.kind === "value");
    replaying++;
    try {
      const run = (id: number, dir: "undo" | "redo") => {
        const v = this.tree.node(id);
        if (v?.cmd?.kind !== "value") return;
        const def = commandDef("value");
        const why = def?.check?.(v.cmd.data, dir) ?? (def ? null : "unknown step");
        if (typeof why === "string") {
          skipped.push(v.label);
          reason = why;
          return;
        }
        void (dir === "undo" ? def!.undo(v.cmd.data) : def!.redo(v.cmd.data));
      };
      up.forEach((id) => run(id, "undo"));
      down.forEach((id) => run(id, "redo"));
      const st = this.stateAt(after);
      if (!onlyValues && st !== undefined) this.applier(st, n);
    } finally {
      replaying--;
    }
    this.emit();
    return { ok: before !== this.tree.current, moved: Math.max(1, up.length + down.length), label: label ?? n.label, ...(skipped.length ? { skipped, reason } : {}) };
  }
  /** The state that holds at a node: its own, else the nearest step above it that has one. */
  private stateAt(id: number): S | undefined {
    for (let x = this.tree.node(id); x; x = x.parent !== null ? this.tree.node(x.parent) : undefined) if (x.state !== undefined) return x.state;
    return undefined;
  }
  /** The last step on the way here that changed this control (mergeKey), or null: "Undo change" on a control (card T17). */
  lastStepOf(key: string): HistNode<S> | null {
    for (let x: HistNode<S> | undefined = this.tree.cur; x && x.parent !== null; x = this.tree.node(x.parent)) {
      const d = x.cmd?.kind === "value" ? (x.cmd.data as { key?: string }) : null;
      if (d?.key === key) return x;
    }
    return null;
  }
  /** Undo just that step: the control goes back to its value before it; the step stays in the tree, and a new step says so. */
  undoStepOf(key: string): StepResult {
    const n = this.lastStepOf(key);
    if (!n || n.cmd?.kind !== "value") return { ok: false, moved: 0, reason: "Nothing changed yet" };
    const def = commandDef("value");
    const d = n.cmd.data as { from: unknown; to: unknown; label: string };
    const why = def?.check?.(n.cmd.data, "undo");
    if (!def || typeof why === "string") return { ok: false, moved: 0, reason: typeof why === "string" ? why : "unknown step" };
    replaying++;
    try {
      void def.undo(n.cmd.data);
    } finally {
      replaying--;
    }
    this.tree.commit({ label: `Undo change: ${n.label}`, cmd: { kind: "value", data: { ...(n.cmd.data as object), from: d.to, to: d.from } }, noGroup: true, size: 64 });
    this.emit();
    return { ok: true, moved: 1, label: n.label };
  }

  private cmdTo(resolve: () => number | null): Promise<StepResult> {
    const run = async (): Promise<StepResult> => {
      const target = resolve();
      if (target === null || !this.tree.node(target)) return { ok: false, moved: 0 };
      this.busy = true;
      this.emit(false);
      const res: StepResult = { ok: true, moved: 0, skipped: [] };
      try {
        const { up, down } = this.tree.route(target);
        const stale = getHistorySettings().whenStale;
        for (const id of up) {
          const n = this.tree.node(id)!;
          const r = await this.runCmd(n, "undo");
          if (r === "stale") {
            res.skipped!.push(n.label);
            res.reason = n.why;
            if (stale === "stop") {
              res.ok = res.moved > 0;
              return res;
            }
            this.tree.current = n.parent!; // moved past it without doing it
            continue;
          }
          if (r !== "done") {
            res.ok = res.moved > 0;
            res.reason = r;
            return res;
          }
          this.tree.current = n.parent!;
          res.moved++;
          res.label = n.label;
        }
        for (const id of down) {
          const n = this.tree.node(id)!;
          const r = await this.runCmd(n, "redo");
          if (r === "stale") {
            res.skipped!.push(n.label);
            res.reason = n.why;
            res.ok = res.moved > 0;
            return res;
          }
          if (r !== "done") {
            res.ok = res.moved > 0;
            res.reason = r;
            return res;
          }
          this.tree.current = n.id;
          this.tree.nodes.get(n.parent!)!.follow = n.id;
          res.moved++;
          res.label = n.label;
        }
        if (!res.moved && res.skipped!.length) res.ok = false;
        return res;
      } finally {
        this.busy = false;
        this.emit();
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** "done", "stale" (does not fit: why is on the node) or an error text. */
  private async runCmd(n: HistNode<S>, dir: "undo" | "redo"): Promise<string> {
    if (n.kind === "irreversible") {
      n.why = n.why ?? "It cannot be undone";
      return `Cannot undo "${n.label}": ${n.why}`;
    }
    if (!n.cmd) return "done"; // a marker (snapshot, external): nothing to run
    const def = commandDef(n.cmd.kind);
    if (!def) return `Cannot ${dir} "${n.label}" (unknown step)`;
    replaying++;
    try {
      const why = def.check ? await def.check(n.cmd.data, dir) : null;
      if (why) {
        n.why = why;
        return "stale";
      }
      const out = await (dir === "undo" ? def.undo(n.cmd.data) : def.redo(n.cmd.data));
      if (out && typeof out === "object" && "data" in out) n.cmd = { kind: n.cmd.kind, data: out.data };
      n.why = undefined;
      return "done";
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      n.why = m;
      return `Could not ${dir} "${n.label}": ${m}`;
    } finally {
      replaying--;
    }
  }

  // ------------------------------------------------------------ naming and saving
  snapshot(name: string): HistNode<S> {
    const n = this.tree.snapshot(name);
    this.emit();
    return n;
  }
  rename(id: number, name: string): void {
    this.tree.rename(id, name);
    this.emit();
  }
  /** Starts over (a project that was replaced from outside). */
  reset(rootState?: S): void {
    this.tree = new HistoryTree<S>(treeOpts(), rootState);
    dropSaved(this.id);
    this.emit(false);
  }

  private scheduleSave(): void {
    if (!mayKeep(this.init) || !getHistorySettings().keep) return;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 900);
  }
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!mayKeep(this.init)) return;
    const s = getHistorySettings();
    if (!s.keep) return;
    if (!this.tree.count) {
      dropSaved(this.id);
      return;
    }
    saveSaved(this.id, this.tree.toJSON(s.keepKb * 1024) as SavedTree<unknown>);
  }
}

// -------------------------------------------------------------------- registry
const scopes = new Map<string, Scope<unknown>>();
const listeners = new Set<() => void>();
let focusId: string | null = null;

export function getScope<S>(id: string, init: ScopeInit<S>): Scope<S> {
  let s = scopes.get(id) as Scope<S> | undefined;
  if (!s) {
    s = new Scope<S>(id, init);
    scopes.set(id, s as Scope<unknown>);
    listeners.forEach((f) => f());
  }
  return s;
}
export const peekScope = (id: string): Scope<unknown> | undefined => scopes.get(id);
export const allScopes = (): Scope<unknown>[] => [...scopes.values()];

/** Drops a scope from memory (saved first). Used when a project is closed for good. */
export function releaseScope(id: string): void {
  const s = scopes.get(id);
  if (!s) return;
  s.flush();
  scopes.delete(id);
  listeners.forEach((f) => f());
}

// ------------------------------------------------- where Ctrl+Z and a change go
/** Pane (main window tab, `[data-pane]`) -> the scope its owner set while it showed. A window without panes (pop-out, snip, draw) has one scope: focusId. */
const paneScope = new Map<string, string>();
/** The tab a place is in: the element's own pane, else the one that shows. Null in a window without panes. */
export function paneOf(el?: Element | null): string | null {
  if (typeof document === "undefined") return null;
  const own = el?.closest?.("[data-pane]") as HTMLElement | null;
  const p = own && !own.hidden ? own : document.querySelector<HTMLElement>("[data-pane]:not([hidden])");
  return p?.getAttribute("data-pane") ?? null;
}
const paneTitle = (pane: string): string => {
  const t = document.querySelector<HTMLElement>(`[role="tab"][data-tab="${CSS.escape(pane)}"]`);
  return (t?.getAttribute("aria-label") || t?.textContent || pane).trim().slice(0, 40) || pane;
};
/** The pane a scope belongs to (for "Go there"), or null. */
export function paneOfScope(id: string): string | null {
  if (id.startsWith("pane:")) return id.slice(5);
  for (const [p, s] of paneScope) if (s === id) return p;
  return null;
}

/** The scope Ctrl+Z goes to: set by the tab or tool the person is in. In the main window it is remembered per tab, so a hidden tab never takes the key (card T5). */
export function setFocusScope(id: string | null): void {
  const pane = paneOf();
  if (id && pane) paneScope.set(pane, id);
  else if (!id && pane) paneScope.delete(pane);
  if (focusId === id) return;
  focusId = id;
  listeners.forEach((f) => f());
}
/** The scope of the place that shows now (undefined: none made yet). */
export const focusScope = (): Scope<unknown> | undefined => {
  const pane = paneOf();
  if (pane) return scopes.get(paneScope.get(pane) ?? "") ?? scopes.get(`pane:${pane}`);
  return focusId ? scopes.get(focusId) : undefined;
};
/** The scope a change at `el` (or the place that shows) goes to; a tab without one of its own gets one on first use. */
export function scopeHere(el?: Element | null): Scope<unknown> {
  const pane = paneOf(el);
  if (pane) {
    const s = scopes.get(paneScope.get(pane) ?? "");
    if (s) return s;
    const t = paneTitle(pane);
    return getScope<unknown>(`pane:${pane}`, { title: t, kind: "cmd", group: t });
  }
  return (focusId ? scopes.get(focusId) : undefined) ?? getScope<unknown>("window", { title: "This window", kind: "cmd" });
}
/** The most recent step in any other scope (card I1: "Nothing to undo here" names it). */
export function lastChangeElsewhere(here: Scope<unknown>): { scope: Scope<unknown>; label: string; time: number } | null {
  let best: { scope: Scope<unknown>; label: string; time: number } | null = null;
  for (const s of scopes.values()) {
    if (s === here || !s.canUndo) continue;
    const n = s.tree.cur;
    if (!best || n.time > best.time) best = { scope: s, label: n.label, time: n.time };
  }
  return best;
}
export const focusScopeId = (): string | null => focusId;
export function onScopes(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

export function flushAll(): void {
  scopes.forEach((s) => s.flush());
}

// The settings apply to every open history at once.
onHistorySettings(() => {
  const o = treeOpts();
  scopes.forEach((s) => {
    s.tree.setOpts(o);
    s.emit(false);
  });
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAll();
  });
}

/** Test hook. */
export function _resetHistoryForTests(): void {
  scopes.clear();
  paneScope.clear();
  focusId = null;
}

/** How much saved history there is (bytes, histories), for the settings. */
export function savedUsage(): { bytes: number; count: number } {
  const idx = readIndex();
  const v = Object.values(idx);
  return { bytes: v.reduce((a, x) => a + x.n, 0), count: v.length };
}
