/**
 * The history tree: one engine under every undo in Lastshot.
 *
 * Every change is a node with a parent. Undo moves to the parent, redo to the
 * child that was followed last, and a new change after an undo adds a second
 * child: the old path is a branch, never thrown away. Linear mode is only a
 * different VIEW of the same tree (it shows and redoes the current path), so
 * switching the setting loses nothing.
 *
 * A node carries either the whole state after the change (small immutable
 * states: the editor project, a snip's shapes, a viewer's picture settings) or
 * a command `{kind, data}` with an inverse registered in `commands.ts` (file
 * moves, stars, tags, pins, settings...). Plain data only, so a tree can be
 * saved and loaded.
 *
 * Pure: no React, no DOM, no storage. `scope.ts` adds those.
 */

export type NodeKind =
  /** An ordinary change. */
  | "edit"
  /** A named restore point (never pruned). */
  | "snapshot"
  /** The state changed outside this history (another window saved, a restart found a newer copy). */
  | "external"
  /** Cannot be undone: it left the app or deleted for good. Shown, never stepped over by Undo. */
  | "irreversible";

export interface CmdRef {
  kind: string;
  data: unknown;
}

export interface HistNode<S = unknown> {
  id: number;
  parent: number | null;
  children: number[];
  /** The child redo goes to (the last one followed). */
  follow: number | null;
  /** "Move 3 items", "Split": verb + object. */
  label: string;
  time: number;
  /** A name the user gave (a snapshot); never pruned. */
  name?: string;
  kind: NodeKind;
  /** The whole state AFTER this change (state scopes). */
  state?: S;
  cmd?: CmdRef;
  /** Rough weight in bytes, for the memory budget. */
  size: number;
  /** Rapid steps with the same key within the group window are one node. */
  group?: string;
  /** Why it cannot be undone any more (a file is gone, a value changed). */
  why?: string;
  /** Loaded from an earlier session. */
  restored?: boolean;
  /** Which of the person's windows or tabs made it, for merged histories. */
  by?: string;
}

export interface TreeOpts {
  /** "tree": every branch is reachable. "linear": only the current path is shown and redone. */
  mode: "tree" | "linear";
  /** Most nodes kept (the root not counted). */
  maxNodes: number;
  /** Most bytes kept; 0 = no byte limit. */
  maxBytes: number;
  /** Steps with the same group key closer than this are one node; 0 = never. */
  groupMs: number;
}

export const DEFAULT_TREE: TreeOpts = { mode: "tree", maxNodes: 200, maxBytes: 64 * 1024 * 1024, groupMs: 600 };

export interface CommitIn<S> {
  label: string;
  state?: S;
  cmd?: CmdRef;
  kind?: NodeKind;
  size?: number;
  /** Same key + close in time = one node (a slider drag, a burst of arrows). */
  group?: string;
  /** Combines the earlier command with this one when grouping; null = cannot merge (a new node). */
  merge?: (prev: CmdRef) => CmdRef | null;
  /** Never merge with the node before, whatever the key. */
  noGroup?: boolean;
  by?: string;
  now?: number;
}

export interface SavedTree<S = unknown> {
  v: 1;
  nodes: HistNode<S>[];
  current: number;
  nextId: number;
}

export class HistoryTree<S = unknown> {
  nodes = new Map<number, HistNode<S>>();
  root = 0;
  current = 0;
  private nextId = 1;
  private lastTouch = 0;
  /** Subtrees cut by pruning count, for the panel ("12 older steps forgotten"). */
  forgotten = 0;
  opts: TreeOpts;

  constructor(opts: Partial<TreeOpts> = {}, rootState?: S, rootLabel = "Start", now = Date.now()) {
    this.opts = { ...DEFAULT_TREE, ...opts };
    this.nodes.set(0, { id: 0, parent: null, children: [], follow: null, label: rootLabel, time: now, kind: "edit", state: rootState, size: 0 });
  }

  // ---------------------------------------------------------------- reading
  node(id: number): HistNode<S> | undefined {
    return this.nodes.get(id);
  }
  get cur(): HistNode<S> {
    return this.nodes.get(this.current)!;
  }
  /** Steps in the tree (the start not counted). */
  get count(): number {
    return this.nodes.size - 1;
  }
  get bytes(): number {
    let n = 0;
    for (const x of this.nodes.values()) n += x.size;
    return n;
  }
  /** Children shown: all in tree mode, only the followed one in linear mode. */
  visibleChildren(id: number): number[] {
    const n = this.nodes.get(id);
    if (!n) return [];
    if (this.opts.mode === "tree") return n.children;
    const f = n.follow !== null && n.children.includes(n.follow) ? n.follow : n.children[n.children.length - 1];
    return f === undefined ? [] : [f];
  }
  get canUndo(): boolean {
    return this.cur.parent !== null;
  }
  get canRedo(): boolean {
    return this.redoTarget() !== null;
  }
  /** The step Undo would revert. */
  get undoLabel(): string | null {
    return this.canUndo ? this.cur.label : null;
  }
  get redoLabel(): string | null {
    const t = this.redoTarget();
    return t === null ? null : this.nodes.get(t)!.label;
  }
  redoTarget(): number | null {
    const v = this.visibleChildren(this.current);
    if (!v.length) return null;
    const f = this.cur.follow;
    return f !== null && v.includes(f) ? f : v[v.length - 1];
  }
  /** Root to `id`, inclusive. */
  pathTo(id: number): number[] {
    const out: number[] = [];
    for (let n: number | null = id; n !== null; n = this.nodes.get(n)?.parent ?? null) out.push(n);
    return out.reverse();
  }
  /** Is `id` the current node or one of its ancestors? */
  onPath(id: number): boolean {
    for (let n: number | null = this.current; n !== null; n = this.nodes.get(n)?.parent ?? null) if (n === id) return true;
    return false;
  }
  /** Ids to undo (current upward) and to redo (downward) to get from the current node to `id`. */
  route(id: number): { up: number[]; down: number[] } {
    const a = this.pathTo(this.current);
    const b = this.pathTo(id);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return { up: a.slice(i).reverse(), down: b.slice(i) };
  }
  /** Follow the redo chain from `id` to the end of its branch. */
  tip(id: number): number {
    let n = id;
    for (;;) {
      const node = this.nodes.get(n)!;
      const v = node.children;
      if (!v.length) return n;
      n = node.follow !== null && v.includes(node.follow) ? node.follow : v[v.length - 1];
    }
  }
  /** Nodes in the order they were made. */
  chronological(): HistNode<S>[] {
    return [...this.nodes.values()].sort((a, b) => a.id - b.id);
  }

  // ---------------------------------------------------------------- writing
  /** Adds a change after the current node; returns the node (the merged one when grouped). */
  commit(c: CommitIn<S>): HistNode<S> {
    const now = c.now ?? Date.now();
    const cur = this.cur;
    const size = c.size ?? 0;
    if (
      c.group &&
      !c.noGroup &&
      this.opts.groupMs > 0 &&
      cur.parent !== null &&
      cur.group === c.group &&
      !cur.name &&
      cur.kind === "edit" &&
      !cur.children.length &&
      now - this.lastTouch <= this.opts.groupMs
    ) {
      let cmd = c.cmd;
      let ok = true;
      if (c.cmd && cur.cmd) {
        const m = c.merge?.(cur.cmd);
        if (m) cmd = m;
        else ok = false;
      }
      if (ok) {
        if (c.state !== undefined) cur.state = c.state;
        if (cmd) cur.cmd = cmd;
        cur.label = c.label;
        cur.size = size || cur.size;
        this.lastTouch = now;
        return cur;
      }
    }
    const n: HistNode<S> = {
      id: this.nextId++,
      parent: this.current,
      children: [],
      follow: null,
      label: c.label,
      time: now,
      kind: c.kind ?? "edit",
      state: c.state,
      cmd: c.cmd,
      size,
      group: c.group,
      by: c.by,
    };
    this.nodes.set(n.id, n);
    cur.children.push(n.id);
    cur.follow = n.id;
    this.current = n.id;
    this.lastTouch = now;
    this.prune();
    return n;
  }

  /** Moves to the parent. Returns the node now current, or null at the start. */
  undo(): HistNode<S> | null {
    const p = this.cur.parent;
    if (p === null) return null;
    this.current = p;
    this.lastTouch = 0;
    return this.cur;
  }

  /** Moves to the followed child. */
  redo(): HistNode<S> | null {
    const t = this.redoTarget();
    if (t === null) return null;
    this.current = t;
    this.lastTouch = 0;
    return this.cur;
  }

  /** Makes `id` current and remembers the way, so redo follows it. */
  jump(id: number): HistNode<S> | null {
    if (!this.nodes.has(id)) return null;
    const path = this.pathTo(id);
    for (let i = 0; i + 1 < path.length; i++) this.nodes.get(path[i])!.follow = path[i + 1];
    this.current = id;
    this.lastTouch = 0;
    return this.cur;
  }

  /**
   * The tip of the next (dir 1) or previous (-1) branch at the nearest fork
   * at or above the current node; null when there is no fork.
   */
  siblingBranch(dir: 1 | -1): number | null {
    for (let n: number | null = this.current; n !== null; ) {
      const node: HistNode<S> = this.nodes.get(n)!;
      if (node.parent === null) return null;
      const sib = this.nodes.get(node.parent)!.children;
      if (sib.length > 1) {
        const i = sib.indexOf(n);
        const j = (i + dir + sib.length) % sib.length;
        return this.tip(sib[j]);
      }
      n = node.parent;
    }
    return null;
  }

  /** The forks above the current node: how many branches, which one is current. */
  forkInfo(): { at: number; count: number; index: number } | null {
    for (let n: number | null = this.current; n !== null; ) {
      const node: HistNode<S> = this.nodes.get(n)!;
      if (node.parent === null) return null;
      const sib = this.nodes.get(node.parent)!.children;
      if (sib.length > 1) return { at: node.parent, count: sib.length, index: sib.indexOf(n) };
      n = node.parent;
    }
    return null;
  }

  rename(id: number, name: string | undefined): void {
    const n = this.nodes.get(id);
    if (!n) return;
    const t = name?.trim();
    n.name = t || undefined;
    if (!t && n.kind === "snapshot") n.kind = "edit";
    if (t && n.kind === "edit") n.kind = "snapshot";
  }

  /** Adds a named restore point at the current node (or names it when it is a step). */
  snapshot(name: string, now = Date.now()): HistNode<S> {
    const cur = this.cur;
    if (cur.parent !== null) {
      this.rename(cur.id, name);
      return cur;
    }
    // At the start: a snapshot node holding the same state.
    return this.commit({ label: name, state: cur.state, kind: "snapshot", noGroup: true, now, size: 0 });
  }

  /** Changes every stored state (a renamed file's path in every earlier version of a project). */
  mapStates(fn: (s: S) => S): void {
    for (const n of this.nodes.values()) if (n.state !== undefined) n.state = fn(n.state);
  }

  setOpts(o: Partial<TreeOpts>): void {
    this.opts = { ...this.opts, ...o };
    this.prune();
  }

  // ---------------------------------------------------------------- pruning
  /**
   * Keeps the tree inside its limits. Oldest first: leaves that are off the
   * current path and unnamed; then the start of the current path (the next
   * step becomes the new start). Named nodes and the current path stay.
   */
  prune(): void {
    const over = () => this.count > this.opts.maxNodes || (this.opts.maxBytes > 0 && this.bytes > this.opts.maxBytes);
    let guard = this.nodes.size + 5;
    while (over() && guard-- > 0) {
      let victim: HistNode<S> | undefined;
      for (const n of this.nodes.values()) {
        if (n.id === 0 || n.children.length || n.name || n.kind === "snapshot" || this.onPath(n.id)) continue;
        if (!victim || n.id < victim.id) victim = n;
      }
      if (victim) {
        this.removeLeaf(victim);
        continue;
      }
      // A chain on the current path: the first step becomes the start.
      const r = this.nodes.get(0)!;
      if (r.children.length !== 1) break;
      const first = this.nodes.get(r.children[0])!;
      if (first.name || first.kind === "snapshot" || first.id === this.current) break;
      this.squashIntoRoot(first);
    }
  }

  private removeLeaf(n: HistNode<S>): void {
    const p = this.nodes.get(n.parent!)!;
    p.children = p.children.filter((c) => c !== n.id);
    if (p.follow === n.id) p.follow = p.children[p.children.length - 1] ?? null;
    this.nodes.delete(n.id);
    this.forgotten++;
  }

  private squashIntoRoot(first: HistNode<S>): void {
    const r = this.nodes.get(0)!;
    r.state = first.state;
    r.children = first.children;
    r.follow = first.follow;
    r.time = first.time;
    for (const c of first.children) this.nodes.get(c)!.parent = 0;
    this.nodes.delete(first.id);
    this.forgotten++;
  }

  // ---------------------------------------------------------------- saving
  toJSON(budgetBytes = 0): SavedTree<S> {
    let nodes = [...this.nodes.values()];
    if (budgetBytes > 0) {
      // Save a smaller copy: drop the oldest off-path leaves, then the oldest path steps, until it fits.
      const copy = new HistoryTree<S>({ ...this.opts, maxNodes: this.opts.maxNodes, maxBytes: 0 });
      copy.nodes = new Map(nodes.map((n) => [n.id, { ...n, children: [...n.children] }]));
      copy.current = this.current;
      copy.nextId = this.nextId;
      let total = this.bytes;
      let guard = nodes.length;
      while (total > budgetBytes && copy.count > 1 && guard-- > 0) {
        const before = copy.count;
        copy.opts.maxNodes = copy.count - 1;
        copy.prune();
        if (copy.count === before) break;
        total = copy.bytes;
      }
      nodes = [...copy.nodes.values()];
    }
    return { v: 1, nodes: nodes.map((n) => ({ ...n })), current: this.current, nextId: this.nextId };
  }

  static fromJSON<S>(j: SavedTree<S>, opts: Partial<TreeOpts> = {}): HistoryTree<S> | null {
    if (!j || j.v !== 1 || !Array.isArray(j.nodes) || !j.nodes.length) return null;
    const t = new HistoryTree<S>(opts);
    t.nodes = new Map();
    for (const n of j.nodes) {
      if (typeof n.id !== "number" || !Array.isArray(n.children)) return null;
      t.nodes.set(n.id, { ...n, restored: true });
    }
    if (!t.nodes.has(0) || !t.nodes.has(j.current)) return null;
    // Every link must point at a node that exists.
    for (const n of t.nodes.values()) {
      if (n.parent !== null && !t.nodes.has(n.parent)) return null;
      n.children = n.children.filter((c) => t.nodes.has(c));
      if (n.follow !== null && !t.nodes.has(n.follow)) n.follow = n.children[n.children.length - 1] ?? null;
    }
    t.current = j.current;
    t.nextId = Math.max(j.nextId, ...[...t.nodes.keys()].map((k) => k + 1));
    return t;
  }
}

/** A cheap size estimate (bytes) of a JSON-like value. */
export function approxSize(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}
