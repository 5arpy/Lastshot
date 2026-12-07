import { beforeEach, describe, expect, it } from "vitest";
import { HistoryTree } from "./tree";
import { Scope, _resetHistoryForTests, getScope } from "./scope";
import { registerCommand } from "./commands";
import { DEFAULT_HISTORY_SETTINGS, sanitize, setHistorySettings } from "./settings";

class Mem {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}
beforeEach(() => {
  (globalThis as unknown as { localStorage: Mem }).localStorage = new Mem();
  _resetHistoryForTests();
  setHistorySettings({ ...DEFAULT_HISTORY_SETTINGS });
});

const make = (o = {}) => new HistoryTree<string>({ groupMs: 0, ...o }, "a");

describe("HistoryTree", () => {
  it("undoes and redoes along a line", () => {
    const t = make();
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    expect(t.cur.state).toBe("c");
    expect(t.undo()?.state).toBe("b");
    expect(t.undo()?.state).toBe("a");
    expect(t.undo()).toBeNull();
    expect(t.redo()?.state).toBe("b");
    expect(t.redo()?.state).toBe("c");
    expect(t.redo()).toBeNull();
  });

  it("keeps the old path as a branch when a new edit follows an undo", () => {
    const t = make();
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    t.undo();
    t.commit({ label: "d", state: "d" });
    expect(t.count).toBe(3);
    expect(t.node(1)!.children.length).toBe(2);
    t.undo();
    expect(t.redo()?.state).toBe("d");
    const other = t.siblingBranch(-1)!;
    expect(t.node(other)!.state).toBe("c");
    t.jump(other);
    expect(t.cur.state).toBe("c");
    expect(t.undo()?.state).toBe("b");
    expect(t.redo()?.state).toBe("c");
  });

  it("jumps to any node and routes through the common ancestor", () => {
    const t = make();
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    t.undo();
    t.commit({ label: "d", state: "d" });
    const r = t.route(2);
    expect(r.up).toEqual([3]);
    expect(r.down).toEqual([2]);
    expect(t.route(0)).toEqual({ up: [3, 1], down: [] });
  });

  it("groups rapid steps with the same key, but not different keys or old ones", () => {
    const t = new HistoryTree<number>({ groupMs: 700 }, 0);
    t.commit({ label: "size", state: 1, group: "size", now: 1000 });
    t.commit({ label: "size", state: 2, group: "size", now: 1300 });
    t.commit({ label: "size", state: 3, group: "size", now: 1900 });
    expect(t.count).toBe(1);
    expect(t.cur.state).toBe(3);
    t.commit({ label: "colour", state: 4, group: "colour", now: 2000 });
    expect(t.count).toBe(2);
    t.commit({ label: "colour", state: 5, group: "colour", now: 5000 });
    expect(t.count).toBe(3);
    t.commit({ label: "colour", state: 6, group: "colour", now: 5100, noGroup: true });
    expect(t.count).toBe(4);
  });

  it("never merges into a named step or a step that has children", () => {
    const t = new HistoryTree<number>({ groupMs: 700 }, 0);
    t.commit({ label: "a", state: 1, group: "g", now: 1 });
    t.rename(1, "keep");
    t.commit({ label: "a", state: 2, group: "g", now: 2 });
    expect(t.count).toBe(2);
    t.undo();
    t.commit({ label: "a", state: 3, group: "g", now: 3 });
    expect(t.count).toBe(3);
  });

  it("merges commands only when the merge function agrees", () => {
    const t = new HistoryTree<never>({ groupMs: 700 });
    const merge = (p: { kind: string; data: unknown }) => ({ kind: p.kind, data: (p.data as number) + 1 });
    t.commit({ label: "x", cmd: { kind: "k", data: 1 }, group: "g", now: 1, merge });
    t.commit({ label: "x", cmd: { kind: "k", data: 1 }, group: "g", now: 2, merge });
    expect(t.count).toBe(1);
    expect(t.cur.cmd!.data).toBe(2);
    t.commit({ label: "x", cmd: { kind: "k", data: 1 }, group: "g", now: 3 });
    expect(t.count).toBe(2);
  });

  it("linear mode shows and redoes only the current path, and loses nothing", () => {
    const t = make({ mode: "linear" });
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    t.undo();
    t.commit({ label: "d", state: "d" });
    t.undo();
    expect(t.visibleChildren(1)).toHaveLength(1);
    expect(t.redo()?.state).toBe("d");
    expect(t.count).toBe(3);
    t.setOpts({ mode: "tree" });
    expect(t.visibleChildren(1)).toHaveLength(2);
  });

  it("limits steps: forgets off-path leaves first, then the oldest steps; named and current stay", () => {
    const t = make({ maxNodes: 4 });
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    t.undo();
    t.commit({ label: "d", state: "d" });
    t.commit({ label: "e", state: "e" });
    t.commit({ label: "f", state: "f" });
    expect(t.count).toBeLessThanOrEqual(4);
    expect([...t.nodes.values()].some((n) => n.state === "c")).toBe(false);
    expect(t.cur.state).toBe("f");
    for (let i = 0; i < 20; i++) t.commit({ label: "x" + i, state: "x" + i });
    expect(t.count).toBeLessThanOrEqual(4);
    while (t.undo());
    expect(t.cur.state).toBeDefined();
  });

  it("never prunes a named step", () => {
    const t = make({ maxNodes: 3 });
    t.commit({ label: "b", state: "b" });
    t.rename(1, "good");
    for (let i = 0; i < 10; i++) t.commit({ label: "x" + i, state: "x" + i });
    expect(t.node(1)?.name).toBe("good");
  });

  it("limits memory in bytes", () => {
    const t = make({ maxBytes: 100, maxNodes: 1000 });
    for (let i = 0; i < 10; i++) t.commit({ label: "x", state: "x", size: 30 });
    expect(t.bytes).toBeLessThanOrEqual(100 + 30);
    expect(t.count).toBeLessThan(10);
  });

  it("names a snapshot at the start and at a step", () => {
    const t = make();
    const s = t.snapshot("Original");
    expect(s.kind).toBe("snapshot");
    expect(t.cur.parent).toBe(0);
    t.commit({ label: "b", state: "b" });
    t.snapshot("Version 2");
    expect(t.cur.name).toBe("Version 2");
    t.rename(t.current, "");
    expect(t.cur.name).toBeUndefined();
  });

  it("saves and loads, keeps links valid, rejects broken data", () => {
    const t = make();
    t.commit({ label: "b", state: "b" });
    t.commit({ label: "c", state: "c" });
    t.undo();
    t.commit({ label: "d", state: "d" });
    const back = HistoryTree.fromJSON<string>(JSON.parse(JSON.stringify(t.toJSON())))!;
    expect(back.count).toBe(3);
    expect(back.cur.state).toBe("d");
    expect(back.cur.restored).toBe(true);
    back.commit({ label: "e", state: "e" });
    expect(back.node(4)?.state).toBe("e");
    expect(HistoryTree.fromJSON({ v: 2 } as never)).toBeNull();
    expect(HistoryTree.fromJSON({ v: 1, nodes: [{ id: 0, parent: null, children: [], follow: null, label: "", time: 0, kind: "edit", size: 0 }], current: 9, nextId: 1 })).toBeNull();
  });

  it("saves a smaller copy within a byte budget and keeps the current path", () => {
    const t = make({ maxNodes: 1000 });
    for (let i = 0; i < 50; i++) t.commit({ label: "x" + i, state: "x" + i, size: 100 });
    const j = t.toJSON(1000);
    expect(j.nodes.length).toBeLessThanOrEqual(11);
    const back = HistoryTree.fromJSON<string>(j)!;
    expect(back.cur.state).toBe("x49");
    expect(back.undo()).not.toBeNull();
  });

  it("maps every stored state (renamed file in old versions)", () => {
    const t = make();
    t.commit({ label: "b", state: "b" });
    t.mapStates((s) => s.toUpperCase());
    expect(t.cur.state).toBe("B");
    expect(t.node(0)!.state).toBe("A");
  });
});

describe("Scope (state)", () => {
  it("applies states on undo, redo and jump, and refuses when nobody is attached", async () => {
    const s = new Scope<string>("t", { title: "Test", kind: "state", rootState: "a" });
    s.record("a", "b", "b");
    expect((await s.undo()).ok).toBe(false);
    expect((await s.undo()).reason).toMatch(/Open Test/);
    let shown = "";
    s.attach((st) => (shown = st));
    expect((await s.undo()).ok).toBe(true);
    expect(shown).toBe("a");
    expect((await s.redo()).label).toBe("b");
    expect(shown).toBe("b");
    s.record("b", "c", "c");
    await s.undo();
    s.record("b", "d", "d");
    expect(s.tree.count).toBe(3);
    await s.switchBranch(-1);
    expect(shown).toBe("c");
    const back = await s.jump(0);
    expect(back.ok).toBe(true);
    expect(back.moved).toBe(2); // c -> b -> a: a jump counts the steps it crosses
    expect(shown).toBe("a");
  });

  it("keeps what was really there when the state changed outside the history", async () => {
    const s = new Scope<string>("t", { title: "Test", kind: "state", rootState: "a" });
    let shown = "";
    s.attach((st) => (shown = st));
    s.record("a", "b", "b");
    s.record("b+", "c", "c");
    await s.undo();
    expect(shown).toBe("b+");
  });

  it("saves to storage and loads again (persistence)", () => {
    const s = new Scope<string>("p:1", { title: "P", kind: "state", persist: true, rootState: "a" });
    s.record("a", "b", "b");
    s.flush();
    const again = new Scope<string>("p:1", { title: "P", kind: "state", persist: true, rootState: "a" });
    expect(again.restoredFromSession).toBe(true);
    expect(again.tree.cur.state).toBe("b");
    const rejected = new Scope<string>("p:1", { title: "P", kind: "state", persist: true, accept: () => false });
    expect(rejected.restoredFromSession).toBe(false);
    setHistorySettings({ keep: false });
    const off = new Scope<string>("p:1", { title: "P", kind: "state", persist: true });
    expect(off.restoredFromSession).toBe(false);
  });

  it("registry returns the same scope for an id", () => {
    expect(getScope("x", { title: "X", kind: "state" })).toBe(getScope("x", { title: "X", kind: "state" }));
  });
});

describe("Scope (commands)", () => {
  const log: string[] = [];
  let present = true;
  registerCommand<{ n: number }>("t.cmd", {
    undo: (d) => void log.push("undo" + d.n),
    redo: (d) => void log.push("redo" + d.n),
    check: (_d, dir) => (dir === "undo" && !present ? "it is gone" : null),
  });
  beforeEach(() => {
    log.length = 0;
    present = true;
  });

  it("runs inverses in order, along a branch route", async () => {
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("one", { kind: "t.cmd", data: { n: 1 } });
    s.recordCmd("two", { kind: "t.cmd", data: { n: 2 } });
    await s.undo();
    s.recordCmd("three", { kind: "t.cmd", data: { n: 3 } });
    log.length = 0;
    const r = await s.jump(2);
    expect(log).toEqual(["undo3", "redo2"]);
    expect(r.moved).toBe(2);
    expect(s.tree.current).toBe(2);
  });

  it("skips a step that no longer fits, says why, and goes on", async () => {
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("one", { kind: "t.cmd", data: { n: 1 } });
    s.recordCmd("two", { kind: "t.cmd", data: { n: 2 } });
    present = false;
    const r = await s.undo();
    expect(r.skipped).toEqual(["two", "one"]);
    expect(s.tree.node(2)!.why).toBe("it is gone");
    expect(log).toEqual([]);
    expect(s.tree.current).toBe(0);
  });

  it("stops at a step that no longer fits when set to stop", async () => {
    setHistorySettings({ whenStale: "stop" });
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("one", { kind: "t.cmd", data: { n: 1 } });
    present = false;
    const r = await s.undo();
    expect(r.ok).toBe(false);
    expect(s.tree.current).toBe(1);
  });

  it("never undoes an irreversible step", async () => {
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("one", { kind: "t.cmd", data: { n: 1 } });
    s.irreversible("Deleted for good", "it did not go to the Recycle Bin");
    const r = await s.undo();
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Cannot undo/);
    expect(log).toEqual([]);
    expect(s.tree.current).toBe(2);
  });

  it("reports an error from the inverse and stays where it was", async () => {
    registerCommand("t.fail", { undo: () => Promise.reject(new Error("boom")), redo: () => {} });
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("bad", { kind: "t.fail", data: null });
    const r = await s.undo();
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/boom/);
    expect(s.tree.current).toBe(1);
  });

  it("runs two undos one after the other (no overlap)", async () => {
    const order: string[] = [];
    registerCommand<number>("t.slow", {
      undo: async (n) => {
        order.push("s" + n);
        await new Promise((r) => setTimeout(r, 10));
        order.push("e" + n);
      },
      redo: () => {},
    });
    const s = new Scope<never>("c", { title: "C", kind: "cmd" });
    s.recordCmd("1", { kind: "t.slow", data: 1 });
    s.recordCmd("2", { kind: "t.slow", data: 2 });
    await Promise.all([s.undo(), s.undo()]);
    expect(order).toEqual(["s2", "e2", "s1", "e1"]);
  });
});

describe("settings", () => {
  it("clamps and falls back", () => {
    const s = sanitize({ depth: 99999, memoryMb: -4, groupMs: "x", mode: "linear", keep: "no" });
    expect(s.depth).toBe(2000);
    expect(s.memoryMb).toBe(4);
    expect(s.groupMs).toBe(DEFAULT_HISTORY_SETTINGS.groupMs);
    expect(s.mode).toBe("linear");
    expect(s.keep).toBe(true);
  });
  it("applies to open histories", () => {
    const s = getScope("z", { title: "Z", kind: "state", rootState: 0 });
    setHistorySettings({ mode: "linear", depth: 7 });
    expect(s.tree.opts.mode).toBe("linear");
    expect(s.tree.opts.maxNodes).toBe(7);
  });
});
